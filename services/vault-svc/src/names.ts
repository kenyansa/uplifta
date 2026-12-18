// How alike two names are. A card, a phone company and a field officer each
// write the same person differently: in another order, without the middle name,
// or with other letters.

/** Its words, all written one way. */
export const words = (name: string): string[] =>
  name
    .normalize("NFD")
    // Accents, and apostrophes as in Ng'ang'a.
    .replace(/[\p{M}'’ʼ`]/gu, "")
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter((word) => word !== "");

/** Jaro-Winkler, from 0 to 1. */
export function jaroWinkler(a: string, b: string): number {
  if (a === b) return 1;
  const reach = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const taken = new Set<number>();
  const inA: string[] = [];
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - reach); j <= Math.min(b.length - 1, i + reach); j++) {
      if (taken.has(j) || a[i] !== b[j]) continue;
      taken.add(j);
      inA.push(a.charAt(i));
      break;
    }
  }
  const same = inA.length;
  if (same === 0) return 0;
  const inB = [...taken].sort((x, y) => x - y).map((j) => b.charAt(j));
  const swapped = inA.filter((letter, n) => letter !== inB[n]).length / 2;
  const jaro = (same / a.length + same / b.length + (same - swapped) / same) / 3;
  let start = 0;
  while (start < 4 && a[start] !== undefined && a[start] === b[start]) start++;
  return jaro + start * 0.1 * (1 - jaro);
}

/**
 * Another first letter is mostly another name: Otieno and Atieno are brother
 * and sister. Better that a person looks at Catherine and Katherine too.
 */
const OTHER_START = 0.75;
const alike = (a: string, b: string) =>
  jaroWinkler(a, b) * (b.startsWith(a.charAt(0)) ? 1 : OTHER_START);

/** For each name that only one of the two has. */
const MISSING = 5;
/** One name alone says little about who it is. */
const ONLY_ONE = 70;

/** From 0 to 100; 100 is the same name, in whatever order. */
export function nameScore(one: string, other: string): number {
  const [few = [], many = []] = [words(one), words(other)].sort((a, b) => a.length - b.length);
  if (few.length === 0) return 0;
  // The closest pairs first, each word once.
  const pairs = few
    .flatMap((a, i) => many.map((b, j) => ({ i, j, score: alike(a, b) })))
    .sort((x, y) => y.score - x.score);
  const [usedFew, usedMany] = [new Set<number>(), new Set<number>()];
  let total = 0;
  for (const { i, j, score } of pairs) {
    if (usedFew.has(i) || usedMany.has(j)) continue;
    usedFew.add(i);
    usedMany.add(j);
    total += score;
  }
  const missing = many.length - few.length;
  const score = Math.round((100 * total) / few.length) - MISSING * missing;
  const most = few.length === 1 && missing > 0 ? ONLY_ONE : 100;
  return Math.max(0, Math.min(score, most));
}
