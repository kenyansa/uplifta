// When two people may be one (§9.2 KYB-5): what they are looked for by, and how
// alike they are. No keys and no database here, so that it can be measured.
import { nameScore, words } from "./names.ts";

export interface Identity {
  fullName: string;
  /** A day, as 1987-06-05. */
  dateOfBirth: string;
}

/** How a word sounds, roughly, as it is spelled around the Great Lakes and in Malawi. */
export function sound(word: string): string {
  const plain = word
    .replace(/ph/g, "f")
    .replace(/ch/g, "c")
    .replace(/q|k|c(?=[aou])/g, "k")
    .replace(/([bdgkst])h/g, "$1")
    .replace(/ng|ny/g, "n")
    .replace(/z/g, "s")
    .replace(/v/g, "f")
    // One sound in many Bantu languages.
    .replace(/r/g, "l");
  // Vowels vary, but the first letter is another name: Otieno, Atieno.
  return (plain.charAt(0) + plain.slice(1).replace(/[aeiouywh]/g, "")).replace(/(.)\1+/g, "$1");
}

/** More names than these add searches and find nobody new. */
const MOST_WORDS = 4;
const sounds = (name: string): string[] =>
  [...new Set(words(name).map(sound))].slice(0, MOST_WORDS);

function pairs(of: readonly string[]): string[] {
  return of.flatMap((a, i) => of.slice(i + 1).map((b) => [a, b].sort().join("+")));
}
/** 1987-06-05 for 1987-05-06, if there is such a day. */
function swapped(date: string): string | undefined {
  const [year = "", month = "", day = ""] = date.split("-");
  return Number(day) <= 12 && day !== month ? `${year}-${day}-${month}` : undefined;
}

/**
 * What somebody can be found by. Never a name alone: there are few enough of
 * them to try, and to count. Either a birth date and one name, or two names and
 * a birth year.
 */
export function keysOf({ fullName, dateOfBirth }: Identity): string[] {
  const names = sounds(fullName);
  return [
    ...names.map((name) => `day:${dateOfBirth}:${name}`),
    ...pairs(names).map((pair) => `year:${dateOfBirth.slice(0, 4)}:${pair}`),
  ];
}

/** What to look for somebody by: also the year before and after, and day and month swapped. */
export function searchKeysOf({ fullName, dateOfBirth }: Identity): string[] {
  const names = sounds(fullName);
  const year = Number(dateOfBirth.slice(0, 4));
  const days = [dateOfBirth, swapped(dateOfBirth)].filter((day) => day !== undefined);
  return [
    ...days.flatMap((day) => names.map((name) => `day:${day}:${name}`)),
    ...[year - 1, year, year + 1].flatMap((each) =>
      pairs(names).map((pair) => `year:${String(each)}:${pair}`),
    ),
  ];
}

const DAY_MS = 86_400_000;
/** From 0 to 100. Many only know the year they were born in, and digits get misread. */
export function birthScore(a: string, b: string): number {
  if (a === b) return 100;
  if (swapped(a) === b) return 90;
  if (Array.from(a).filter((digit, n) => digit !== b[n]).length === 1) return 85;
  return Math.abs(Date.parse(a) - Date.parse(b)) <= 366 * DAY_MS ? 60 : 0;
}

/** From 0 to 100. Neither a name nor a birth date alone gets anybody to ALIKE. */
export const likeness = (a: Identity, b: Identity): number =>
  Math.round(
    0.7 * nameScore(a.fullName, b.fullName) + 0.3 * birthScore(a.dateOfBirth, b.dateOfBirth),
  );

/** Below this nobody is told of anything. */
export const ALIKE = 75;
