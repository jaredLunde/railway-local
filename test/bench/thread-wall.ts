/**
 * How long a real thread's turns took, from its harness's report: the report's `timings` that are seconds of the
 * thread itself (a turn, a thread, a stage), not of a bring-up, a wall, a sum or a teardown.
 *
 * A harness whose report keeps no timings (the no-IaC one, S8) still says how long its turn took, in the detail of
 * its "the turn completed" check ("status=completed pending=0 50s model=..."): that is read as turn1Seconds, and
 * `from` says so. When neither is there the wall is null, never 0: a thread that ran did not take no time. Pure.
 */
export function threadWall(report: unknown): { seconds: Record<string, number>; wallSeconds: number | null; from: string } {
  const timings = ((report as { timings?: unknown } | undefined)?.timings ?? {}) as Record<string, unknown>;
  const seconds: Record<string, number> = Object.fromEntries(Object.entries(timings).filter(([name, value]) => typeof value === "number" && /Seconds$/.test(name) && !/BringUp|Wall|Sum|Gone/.test(name)) as Array<[string, number]>);
  let from = "the harness report's timings";
  if (Object.keys(seconds).length === 0) {
    const checks = (report as { checks?: unknown } | undefined)?.checks;
    const turns = (Array.isArray(checks) ? checks : []).filter(check => typeof check?.name === "string" && /^the turn completed\b/.test(check.name));
    const said = turns.map(check => /(?:^|\s)(\d+)s(?:\s|$)/.exec(String(check.detail ?? ""))?.[1]);
    if (turns.length > 0 && said.every(each => each !== undefined)) {
      said.forEach((each, index) => (seconds[`turn${index + 1}Seconds`] = Number(each)));
      from = "the detail of the harness report's \"the turn completed\" check (the report keeps no timings)";
    } else from = "not said: the harness report keeps no timings and no turn's seconds";
  }
  const names = Object.keys(seconds);
  return { seconds, wallSeconds: names.length ? Math.round(names.reduce((sum, name) => sum + seconds[name]!, 0)) : null, from };
}
