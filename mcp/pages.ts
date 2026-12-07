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
  /** How many times it was asked, when more than once (`requestSettled`): the answer here is the last one. */
  asks?: number;
  /** How long after the first ask the last one was sent. */
  afterMs?: number;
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

/** No answer, or a gateway's answer (502, 503, 504: what stands in front of the service says it could not reach it). The service's own 500 is its answer. Pure. */
export const unsettled = (result: PageResult): boolean => result.error !== undefined || result.status === 502 || result.status === 503 || result.status === 504;

/** How long pages are asked again for, and how many are asked at once. */
export const SETTLE_MS = 60_000;
export const PAGES_AT_ONCE = 4;

/**
 * The pages, asked until what serves them has settled. Found live (a real thread, 2026-12-07): a check that had just
 * built an image and started the production set beside the dev servers asked eleven pages at once, right after its
 * verdict; none answered in 20 s, the result led with "A PAGE A PERSON WOULD OPEN FAILS", and the same address
 * answered 200 a moment later. So: at most `PAGES_AT_ONCE` requests at a time; and a page that gives no answer, or a
 * gateway's 502/503/504, is asked again (after 2 s, then 4 s, then every 8 s) until `settleMs` from the first ask
 * have passed. Only what it says last is its result, with how many times it was asked. A page that answers 500 is
 * not asked again: that is the service's own answer.
 */
export async function requestSettled(pages: Page[], options: { timeoutMs?: number; settleMs?: number; fetcher?: typeof fetch; sleep?: (ms: number) => Promise<void>; now?: () => number } = {}): Promise<PageResult[]> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const began = now();
  const until = began + (options.settleMs ?? SETTLE_MS);
  const some = async (list: Page[]): Promise<PageResult[]> => {
    const out: PageResult[] = [];
    for (let index = 0; index < list.length; index += PAGES_AT_ONCE) out.push(...(await requestPages(list.slice(index, index + PAGES_AT_ONCE), options)));
    return out;
  };
  const results = await some(pages);
  const asks = new Map<string, number>();
  for (let round = 0; results.some(unsettled) && now() < until; round += 1) {
    await sleep(Math.min([2000, 4000][round] ?? 8000, Math.max(0, until - now())));
    const again = results.filter(unsettled);
    const sentAt = now();
    const answers = await some(again.map(({ service, url }) => ({ service, url })));
    for (const answer of answers) {
      const at = results.findIndex(result => result.url === answer.url);
      const count = (asks.get(answer.url) ?? 1) + 1;
      asks.set(answer.url, count);
      if (at >= 0) results[at] = { ...answer, asks: count, afterMs: sentAt - began };
    }
  }
  return results;
}

/** One page's outcome as a row of a check's evidence: a page that fails is a failed check, counted with the others. Pure. */
export function pageEvidence(result: PageResult): { group: "Page"; ok: boolean; subject: string; what: string; target: string; detail: string } {
  const again = result.asks ? `, asked ${result.asks} times over ${Math.round((result.afterMs ?? 0) / 1000)} s` : "";
  const failed = result.error !== undefined || (result.status ?? 0) >= 500;
  return { group: "Page", ok: !failed, subject: result.service, what: `GET ${new URL(result.url).pathname}`, target: result.url, detail: result.error !== undefined ? `no answer (${result.error})${again}` : `HTTP ${result.status}${again}` };
}

/**
 * The pages' outcome written into a check's structured result, so that the words, the record and the frame say one
 * thing: `pages` (when asked, how many, each result), and every page that failed added as a failed check to
 * whichever tally the result carries (the canvas's `checks`, the workspace reply's `check`). Nothing is added for a
 * page that answered: the wiring's count stays the wiring's. Returns how many failed.
 */
export function recordPages(structured: Record<string, unknown> | undefined, results: PageResult[], asked: string, judged = true): number {
  const rows = results.map(pageEvidence);
  const failures = judged ? rows.filter(row => !row.ok) : [];
  if (!structured || results.length === 0) return failures.length;
  structured.pages = { asked, requested: results.length, failed: failures.length, results: results.map(result => ({ service: result.service, url: result.url, ...(result.status !== undefined ? { status: result.status } : {}), ...(result.error !== undefined ? { error: result.error } : {}), ms: result.ms, ...(result.generation ? { generation: result.generation } : {}), ...(result.asks ? { asks: result.asks, afterMs: result.afterMs } : {}) })) };
  if (!failures.length) return 0;
  const said = `${failures.length === 1 ? "A page" : `${failures.length} pages`} a person would open failed`;
  const checks = structured.checks as { passed: number; failed: number; total: number; verdict: string; failures: unknown[]; results: unknown[] } | undefined;
  if (checks && typeof checks.failed === "number") {
    checks.failed += failures.length;
    checks.total = (checks.total ?? checks.passed) + failures.length;
    checks.failures = [...(checks.failures ?? []), ...failures.map(({ group, subject, what, target, detail }) => ({ group, subject, what, target, detail }))];
    checks.results = [...failures, ...(checks.results ?? [])];
    checks.verdict = `Not verified: ${said}${checks.verdict ? ` (${checks.verdict})` : ""}`;
  }
  const check = structured.check as { passed: number; failed: number; failures?: unknown[] } | undefined;
  if (check && typeof check.failed === "number") {
    check.failed += failures.length;
    check.failures = [...(check.failures ?? []), ...failures.map(row => `Page: ${row.subject} ${row.what} -> ${row.target}: ${row.detail}`)];
  }
  return failures.length;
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
  const asked = (result: PageResult): string => (result.asks ? ` [asked ${result.asks} times: ${result.error !== undefined || (result.status ?? 0) >= 500 ? "still" : "it did not answer at first, and answered"} ${Math.round((result.afterMs ?? 0) / 1000)} s after the first ask]` : "");
  const row = (result: PageResult): string => `  ${result.error !== undefined ? "NO ANSWER" : result.status} ${result.service} ${result.url}${result.error ? ` (${result.error})` : ""}${asked(result)}`;
  const late = results.filter(result => result.asks && result.error === undefined && (result.status ?? 0) < 500);
  const lines = [
    broken.length ? `A PAGE A PERSON WOULD OPEN FAILS: ${broken.map(result => `${result.url} ${result.error !== undefined ? "did not answer" : `answered ${result.status}`}`).join("; ")}. The wiring passing does not make that page work, and neither does the API behind it answering: read railway_logs for ${[...new Set(broken.map(result => result.service))].join(", ")}, fix it, and do not report success before this page answers.` : "",
    `Pages requested as a browser would${broken.length ? "" : " (none answered 5xx)"}:`,
    late.length ? `  ${late.length === 1 ? "One page" : `${late.length} pages`} gave no answer at first and answered when asked again: slow while the sandbox was busy, not failing. Each says how long it took.` : "",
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
