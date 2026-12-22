// Public figures hide small groups of families (D46): a figure resting on
// fewer than 10 beneficiaries, and any figure from which one could be worked
// out. Pure, so that it can be tested on its own.

/** Fewer than this many beneficiaries are never shown on their own. */
export const SMALLEST_GROUP = 10;

export interface Group {
  key: string;
  beneficiaries: number;
}

/**
 * Which groups to hide, and whether the total must be hidden too. A group of
 * 1 to 9 is hidden. Since total minus the groups shown gives the hidden ones
 * together, they must add up to at least 10 between them: if not, the
 * smallest shown group is hidden as well, until they do, or until nothing is
 * left to hide, and then the total is hidden too. Groups of none are shown:
 * zero tells nothing about anybody and hides nothing.
 */
export function suppress(groups: readonly Group[]): { hidden: Set<string>; totalHidden: boolean } {
  const small = (n: number) => n > 0 && n < SMALLEST_GROUP;
  const hidden = new Set(groups.filter((g) => small(g.beneficiaries)).map((g) => g.key));
  const total = groups.reduce((n, g) => n + g.beneficiaries, 0);
  const hiddenSum = () =>
    groups.filter((g) => hidden.has(g.key)).reduce((n, g) => n + g.beneficiaries, 0);
  const shown = () =>
    groups
      .filter((g) => !hidden.has(g.key) && g.beneficiaries > 0)
      .sort((a, b) => a.beneficiaries - b.beneficiaries || (a.key < b.key ? -1 : 1));
  while (hidden.size > 0 && hiddenSum() < SMALLEST_GROUP) {
    const [next] = shown();
    if (next === undefined) break;
    hidden.add(next.key);
  }
  const totalHidden = small(total) || (hidden.size > 0 && hiddenSum() < SMALLEST_GROUP);
  return { hidden, totalHidden };
}
