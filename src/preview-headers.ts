// Preview in a frame. A sandbox's apps are looked at in Railway's dashboard,
// in a frame beside the agent. Many apps forbid framing in production (their
// own `Content-Security-Policy: frame-ancestors`, or `X-Frame-Options`), and a
// frame of such an app stays blank. So, in a sandbox and only there, rlocal's
// router lets ONE kind of page frame the sandbox's public addresses: the
// Railway dashboard the sandbox belongs to. It does that by replacing the
// `frame-ancestors` directive of each enforced policy with the dashboard's
// origin and dropping `X-Frame-Options`; nothing else in the policy, and no
// other header, is touched. An app with no such header is left exactly as it
// is. `rlocal sandbox up --preview-headers app` turns it off: the sandbox then
// serves the app's headers as production would.
//
// Pure and unit-tested (test/preview-headers.test.ts). The same pattern is
// given to Caddy (RE2) and used here (JavaScript), so the test table is a test
// of what the router does; test/sidecar/v4.ts asserts it on a real sandbox.

/** A request carrying this header (value `app`) is answered with the app's own headers: how the state feed reads what was replaced. */
export const AS_IS_HEADER = "X-Rlocal-Headers";
export const AS_IS_VALUE = "app";

/**
 * One `frame-ancestors` directive inside a policy list: at the start of the
 * value or after a `;` (next directive) or `,` (next policy), with its
 * sources. Group 1 is the separator before it and group 2 the space after
 * that, which are put back; the space and separator AFTER the sources are not
 * part of the match, so they stay as they were and two directives in a row
 * are both found.
 */
const DIRECTIVE = "(^|[;,])(\\s*)frame-ancestors(\\s+[^;,\\s]+)*";

/** The policy with every `frame-ancestors` directive naming `origins` instead; byte for byte the same otherwise. A policy without one is returned as it is. */
export function rewriteFrameAncestors(policy: string, origins: string[]): string {
  return policy.replace(new RegExp(DIRECTIVE, "gi"), (_all, before: string, space: string) => `${before}${space}frame-ancestors ${origins.join(" ")}`);
}

/** An origin a dashboard may be served from: scheme and host, nothing a Caddyfile or a header could be broken with. */
export function frameOrigin(value: string): string | undefined {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    return /^[a-z0-9.-]+(:\d+)?$/i.test(url.host) ? `${url.protocol}//${url.host}` : undefined;
  } catch {
    return undefined;
  }
}

/** `--frame-origin a,b` (or `none`) as a list of origins; throws on anything that is not one. */
export function parseFrameOrigins(value: string): string[] {
  if (value.trim() === "" || value.trim() === "none") return [];
  return value.split(",").map(entry => {
    const origin = frameOrigin(entry);
    if (!origin) throw new Error(`--frame-origin takes origins such as https://railway.com (or none), not "${entry.trim()}"`);
    return origin;
  });
}

/** The dashboard(s) a sandbox on this target is looked at from. */
export function dashboardOrigins(target: "railway" | "raildev", env: NodeJS.ProcessEnv = process.env): string[] {
  if (target === "raildev") return [frameOrigin(env.RLOCAL_RAILDEV_DASHBOARD ?? "") ?? "https://railway-develop.com"];
  return ["https://railway.com", "https://railway.app"];
}

/**
 * The Caddy lines, inside a site block, that proxy to `upstream` with the
 * frame headers relaxed for `origins`, and as the app sent them for a request
 * that asks so. `proxy` is the body of the `reverse_proxy` block.
 */
export function caddyFramedProxy(proxy: string[], origins: string[]): string[] {
  // `proxy` is indented for a `reverse_proxy` at the site's top level; inside `handle` it sits one step in.
  const body = proxy.map(line => `\t${line}`);
  // Caddy runs the replacement on every value of the header, all matches; `${1}` and `${2}` are the groups, which Caddy passes to Go's regexp (braced: Go reads `$2frame` as one name).
  const replace = `\t\t\theader_down Content-Security-Policy "(?i)${DIRECTIVE}" "\${1}\${2}frame-ancestors ${origins.join(" ")}"`;
  return [
    `\t@asis header ${AS_IS_HEADER} ${AS_IS_VALUE}`,
    "\thandle @asis {",
    "\t\treverse_proxy {",
    ...body,
    "\t\t}",
    "\t}",
    "\thandle {",
    "\t\treverse_proxy {",
    ...body,
    replace,
    "\t\t\theader_down -X-Frame-Options",
    "\t\t}",
    "\t}",
  ];
}
