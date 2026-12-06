// Which templates of one environment the strays report calls stray. Pure, unit-tested (test/ledger.test.ts).

/** An automatic template's name: `auto-<project>-<slice>-<build inputs>`, two hashes of eight (src/sandbox.ts `autoTemplateName`). */
export const AUTOMATIC = /^(auto-.+-[0-9a-f]{8})-[0-9a-f]{8}$/;

/**
 * The names that are strays among one environment's templates. rlocal keeps the latest automatic template of each
 * slice by design, so the NEWEST of a slice (the only one, or the latest by createdAt) is not a stray; an older one
 * of the same slice is, and so is every template with any other name (a named save, a teardown capture, a built
 * recipe, a save never checked, an automatic name of an earlier form).
 */
export function strayTemplatesOf(templates: Array<{ name: string; createdAt: string }>): Set<string> {
  const newest = new Map<string, { name: string; createdAt: string }>();
  for (const item of templates) {
    const slice = AUTOMATIC.exec(item.name)?.[1];
    if (!slice) continue;
    const held = newest.get(slice);
    if (!held || item.createdAt > held.createdAt) newest.set(slice, item);
  }
  const kept = new Set([...newest.values()].map(item => item.name));
  return new Set(templates.filter(item => !kept.has(item.name)).map(item => item.name));
}
