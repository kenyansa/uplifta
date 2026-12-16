// Screening names of large givers (§6.3) against a mock list. Every name on it
// is made up. A real list would be fetched daily from its publishers.

export interface ListEntry {
  id: string;
  names: readonly string[];
}

export const MOCK_LIST: readonly ListEntry[] = [
  { id: "MOCK-001", names: ["Viktor Dragomirek", "Victor Dragomirek"] },
  { id: "MOCK-002", names: ["Zephyrina Quillfeather"] },
  { id: "MOCK-003", names: ["Ludmil Østervangsen", "L. Ostervangsen"] },
  { id: "MOCK-004", names: ["Balthazar Nightingrove Holdings"] },
];

/** "ØSTERVANGSEN, Ludmil" and "ludmil ostervangsen" are the same words. */
function wordsOf(name: string): string[] {
  return name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/ø/g, "o")
    .replace(/ł/g, "l")
    .replace(/ß/g, "ss")
    .replace(/æ/g, "ae")
    .replace(/['’]/g, "")
    .split(/[^\p{L}]+/u)
    .filter((word) => word !== "");
}

/** One letter added, left out or changed, or two neighbours swapped. */
function oneSlipApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  const [restA, restB] = [a.slice(start), b.slice(start)];
  return (
    restA.slice(1) === restB.slice(1) ||
    restA.slice(1) === restB ||
    restA === restB.slice(1) ||
    (restA.slice(2) === restB.slice(2) && restA.slice(0, 2) === restB.charAt(1) + restB.charAt(0))
  );
}

/** Short words are too alike to forgive a slip: "Ana" is not "Ann". */
const alike = (a: string, b: string) =>
  a === b || (Math.min(a.length, b.length) >= 5 && oneSlipApart(a, b));

/** The entry whose whole name is in this one, in any order, with a slip in each word at most. */
export function findListed(
  name: string,
  list: readonly ListEntry[] = MOCK_LIST,
): ListEntry | undefined {
  const given = wordsOf(name);
  return list.find(({ names }) =>
    names.some((listed) => {
      const left = [...given];
      return wordsOf(listed).every((word) => {
        const at = left.findIndex((candidate) => alike(candidate, word));
        if (at === -1) return false;
        left.splice(at, 1);
        return true;
      });
    }),
  );
}
