// What a person would open, requested after a check (seen in a real thread: a feature broke a page with HTTP 500 from
// its first turn, the model only ever asked the API, and reported success). Two things, neither invented knowledge:
//   - the pages the check can know about: each public service's root, and the paths the caller names in `pages`;
//   - what the sandbox's own router has answered since the generation went live, when the daemon says (5xx by route).
// Pure but for `requestPages`, which makes the requests.

export interface Page {
  service: string;
  url: string;
}
export interface PageResult extends Page {
  status?: number;
  /** The generation the router says answered (`X-Rlocal-Generation`), when it says. */
  generation?: string;
  ms: number;
  error?: string;
}

/** The pages to request: every public service's root, then each named path on each public service. A path may name its service: "web:/u/ada". Pure. */
export function pagesFor(previews: Array<{ name: string; url: string }>, named: unknown): Page[] {
  const base = (url: string): string => url.replace(/\/+$/, "");
  const pages: Page[] = previews.map(preview => ({ service: preview.name, url: `${base(preview.url)}/` }));
  for (const entry of Array.isArray(named) ? named : typeof named === "string" && named.trim() ? [named] : []) {
    const asked = String(entry).trim();
    const split = /^([A-Za-z0-9_-]+):(\/.*)$/.exec(asked);
    const path = split ? split[2]! : asked.startsWith("/") ? asked : "";
    if (!path) continue;
    const on = split ? previews.filter(preview => preview.name === split[1]) : previews;
    for (const preview of on) pages.push({ service: preview.name, url: `${base(preview.url)}${path}` });
  }
  return pages.filter((page, index) => pages.findIndex(other => other.url === page.url) === index).slice(0, 24);
}

/** Requests each page once, all together, following no redirect: the status is the page's own. */
export async function requestPages(pages: Page[], options: { timeoutMs?: number; fetcher?: typeof fetch } = {}): Promise<PageResult[]> {
  const fetcher = options.fetcher ?? fetch;
  return Promise.all(
    pages.map(async (page): Promise<PageResult> => {
      const began = Date.now();
      try {
        const answer = await fetcher(page.url, { redirect: "manual", signal: AbortSignal.timeout(options.timeoutMs ?? 20_000), headers: { accept: "text/html,*/*" } });
        await answer.arrayBuffer().catch(() => {});
        const generation = answer.headers.get("x-rlocal-generation");
        return { ...page, status: answer.status, ...(generation ? { generation } : {}), ms: Date.now() - began };
      } catch (error) {
        return { ...page, ms: Date.now() - began, error: (error instanceof Error ? error.message : String(error)).slice(0, 160) };
      }
    }),
  );
}

/**
 * The pages asked WHILE a check was in flight, when they are the check's own; undefined when they must be asked again
 * after it. They stand only when every one of these holds: the daemon says what runs had been unchanged for longer
 * than the whole wait (`unchangedMs` against `elapsedMs`, two durations, no two clocks compared), so nothing was
 * restarted or made live under them; the check put no service on its production image; every page wanted was asked;
 * and each was answered, below 500, by the generation that was checked. A page that failed is always asked again:
 * what leads a result is its answer after the verdict, as it was before pages were ever asked early. Pure.
 */
export function standingPages(early: PageResult[], wanted: Page[], facts: { generation?: number; unchangedMs?: number; elapsedMs: number; promoted: boolean }): PageResult[] | undefined {
  if (facts.promoted || facts.generation === undefined || facts.unchangedMs === undefined || facts.unchangedMs <= facts.elapsedMs) return undefined;
  const found = wanted.map(page => early.find(result => result.url === page.url));
  if (wanted.length === 0 || found.some(result => !result || result.error !== undefined || (result.status ?? 0) >= 500 || result.generation !== String(facts.generation))) return undefined;
  return found as PageResult[];
}

/** The pages in words. A 5xx (or no answer) on any page leads, loudly: the wiring passing does not make that page work. A 404 on a named path is said, not failed: the path may belong to another service. Pure. */
export function describePages(results: PageResult[], options: { unjudged?: string } = {}): { text: string; failed: boolean } {
  if (results.length === 0) return { text: "", failed: false };
  // Which services the sandbox runs is not known: a page that does not answer may be a service left out by design, so it is said and not counted.
  if (options.unjudged) {
    const silent = results.filter(result => result.error !== undefined || (result.status ?? 0) >= 500);
    const line = (result: PageResult): string => `  ${result.error !== undefined ? "NO ANSWER" : result.status} ${result.service} ${result.url}${result.error ? ` (${result.error})` : ""}`;
    return { text: [silent.length ? `${silent.length === 1 ? "A page" : `${silent.length} pages`} did not answer (${silent.map(result => `${result.service} ${result.error !== undefined ? "no answer" : result.status}`).join(", ")}), and that is NOT counted as a failure here: ${options.unjudged}` : "", "Pages requested as a browser would:", ...results.map(line)].filter(Boolean).join("\n"), failed: false };
  }
  const broken = results.filter(result => result.error !== undefined || (result.status ?? 0) >= 500);
  const row = (result: PageResult): string => `  ${result.error !== undefined ? "NO ANSWER" : result.status} ${result.service} ${result.url}${result.error ? ` (${result.error})` : ""}`;
  const lines = [
    broken.length ? `A PAGE A PERSON WOULD OPEN FAILS: ${broken.map(result => `${result.url} ${result.error !== undefined ? "did not answer" : `answered ${result.status}`}`).join("; ")}. The wiring passing does not make that page work, and neither does the API behind it answering: read railway_logs for ${[...new Set(broken.map(result => result.service))].join(", ")}, fix it, and do not report success before this page answers.` : "",
    `Pages requested as a browser would${broken.length ? "" : " (none answered 5xx)"}:`,
    ...results.map(row),
    results.every(result => new URL(result.url).pathname === "/") ? 'Only each service\'s root was requested. If your change shows on another page, name it: railway_check pages=["/the/path"].' : "",
  ];
  return { text: lines.filter(Boolean).join("\n"), failed: broken.length > 0 };
}

/** What the sandbox's router has answered since a generation went live, as its daemon reports it. */
export interface Seen {
  /** The generation these were counted on. */
  generation: number;
  /** `lastAt`: when the route last answered so. `beforeLastPass`: that was before the sandbox's last passing check (the daemon's mark). */
  errors: Array<{ service?: string; method?: string; path: string; status: number; count: number; lastAt?: string; beforeLastPass?: boolean }>;
}

const seenRow = (entry: Seen["errors"][number], when = false): string =>
  `${entry.method ?? "GET"} ${entry.service ? `${entry.service} ` : ""}${entry.path} answered ${entry.status} (${entry.count} time${entry.count === 1 ? "" : "s"}${when && entry.lastAt ? `, last at ${entry.lastAt.slice(11, 19)} UTC` : ""})`;

/**
 * The router's 5xx by route, in two parts. `now`: the routes that failed since the sandbox's last passing check (or
 * with no such check): this leads a result. `before`: the routes the daemon marks as last seen BEFORE its last passing
 * check: history, said after the verdict and never as a failure (found live: a check that passed after an outage
 * led with the 503 the outage had drawn). Each is "" when it has no row. Pure.
 */
export function seenSaid(seen: Seen | undefined): { now: string; before: string } {
  const errors = (seen?.errors ?? []).filter(entry => entry.status >= 500);
  const current = errors.filter(entry => !entry.beforeLastPass);
  const old = errors.filter(entry => entry.beforeLastPass);
  return {
    now: seen && current.length ? `REQUESTS FAILED on generation ${seen.generation}, by the sandbox's own router's count: ${current.slice(0, 8).map(entry => seenRow(entry)).join("; ")}${current.length > 8 ? `; and ${current.length - 8} more routes` : ""}. Something a person or a test opened is broken on the code that is live: look before you report.` : "",
    before: seen && old.length ? `History, not a failure now: before the last passing check the sandbox's router had counted, on generation ${seen.generation}: ${old.slice(0, 8).map(entry => seenRow(entry, true)).join("; ")}${old.length > 8 ? `; and ${old.length - 8} more routes` : ""}. The check that passed came after ${old.length === 1 && old[0]!.count === 1 ? "it" : "them"}.` : "",
  };
}

/** The router's 5xx since the last passing check, in words; "" when there is none, or the daemon does not report. Pure. */
export const describeSeen = (seen: Seen | undefined): string => seenSaid(seen).now;
