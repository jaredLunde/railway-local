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
  errors: Array<{ service?: string; method?: string; path: string; status: number; count: number }>;
}

/** The router's 5xx by route, in words; "" when the daemon reported none, or does not report. Pure. */
export function describeSeen(seen: Seen | undefined): string {
  const errors = (seen?.errors ?? []).filter(entry => entry.status >= 500);
  if (!seen || errors.length === 0) return "";
  return `REQUESTS FAILED on generation ${seen.generation}, by the sandbox's own router's count: ${errors.slice(0, 8).map(entry => `${entry.method ?? "GET"} ${entry.service ? `${entry.service} ` : ""}${entry.path} answered ${entry.status} (${entry.count} time${entry.count === 1 ? "" : "s"})`).join("; ")}${errors.length > 8 ? `; and ${errors.length - 8} more routes` : ""}. Something a person or a test opened is broken on the code that is live: look before you report.`;
}
