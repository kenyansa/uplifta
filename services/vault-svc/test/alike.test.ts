// How well duplicates are told from others (PLAN 3.3), on made-up people. The
// keys are used without Vault here; similar.test.ts uses the real one.
import { describe, expect, it } from "vitest";
import {
  ALIKE,
  birthScore,
  keysOf,
  likeness,
  searchKeysOf,
  sound,
  type Identity,
} from "../src/alike.ts";
import { perMinute } from "../src/guard.ts";

it.each([
  ["mohammed", "muhammad"],
  ["odhiambo", "odiambo"],
  ["achieng", "achien"],
  ["catherine", "katherine"],
  ["banda", "bandah"],
  ["phiri", "firi"],
  ["mwangi", "mwanki"],
])("hears %s and %s as %s", (a, b) => {
  expect(sound(a) === sound(b)).toBe(b !== "mwanki");
});
it("does not take a brother for his sister", () => {
  expect(sound("otieno")).not.toBe(sound("atieno"));
});

it("knows how birth dates go wrong", () => {
  const born = "1987-06-05";
  const scores = ["1987-06-05", "1987-05-06", "1957-06-05", "1988-01-30", "1979-03-11"];
  expect(scores.map((other) => birthScore(born, other))).toEqual([100, 90, 85, 60, 0]);
});

it("never looks for a name alone", () => {
  const person = { fullName: "Achieng Atieno Odhiambo", dateOfBirth: "1987-06-05" };
  for (const key of [...keysOf(person), ...searchKeysOf(person)]) {
    expect(key).toMatch(/^day:\d{4}-\d{2}-\d{2}:.|^year:\d{4}:.+\+./);
  }
  expect(keysOf({ ...person, fullName: "Achieng" })).toEqual([
    `day:1987-06-05:${sound("achieng")}`,
  ]);
});

it("lets nobody ask without end", () => {
  let now = 0;
  const ask = perMinute(60, () => now);
  for (let n = 0; n < 60; n++) ask();
  expect(ask).toThrow("too_many_questions");
  now += 1000;
  ask();
  expect(ask).toThrow("too_many_questions");
});

describe("on a thousand people and known duplicates", () => {
  const FIRST =
    "Achieng Otieno Akinyi Ochieng Atieno Onyango Adhiambo Mohammed Wanjiku Kamau Njeri Grace Chikondi Thoko Mphatso Limbani Tadala Kondwani Chisomo Baraka".split(
      " ",
    );
  const LAST =
    "Odhiambo Awino Owuor Anyango Okoth Auma Banda Phiri Mbewe Chirwa Nyirenda Mwangi Njoroge Hassan Wafula Kiptoo Cheruiyot Nekesa Barasa Were".split(
      " ",
    );
  // The same people every time.
  let seed = 20261218;
  const upTo = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * n);
  };
  const pick = (list: readonly string[]) => list[upTo(list.length)] ?? "";
  const day = () =>
    new Date(Date.UTC(1945 + upTo(60), upTo(12), 1 + upTo(28))).toISOString().slice(0, 10);

  type Placed = Identity & { village: number };
  const people: Placed[] = Array.from({ length: 1000 }, () => ({
    fullName: [pick(FIRST), ...(upTo(3) === 0 ? [pick(FIRST)] : []), pick(LAST)].join(" "),
    dateOfBirth: day(),
    village: upTo(10),
  }));
  const misspelled = (name: string) =>
    name.replace("dh", "d").replace("Mohammed", "Muhammad").replace("ch", "c").replace(/a$/, "ah");
  const CHANGES: Record<string, (person: Placed) => Placed> = {
    "name order swapped": (p) => ({ ...p, fullName: p.fullName.split(" ").reverse().join(" ") }),
    "name misspelled": (p) => ({ ...p, fullName: misspelled(p.fullName) }),
    // Not what the sounds were made for.
    "two letters mistyped": (p) => ({
      ...p,
      fullName: p.fullName.replace(/^(..)./, "$1x").replace(/.(.)$/, "m$1"),
    }),
    "middle name left out": (p) => {
      const all = p.fullName.split(" ");
      return { ...p, fullName: `${all[0] ?? ""} ${all.at(-1) ?? ""}` };
    },
    "birth date with one digit wrong": (p) => ({
      ...p,
      dateOfBirth: p.dateOfBirth.replace(/\d$/, (digit) => (digit === "1" ? "2" : "1")),
    }),
    "day and month swapped": (p) => {
      const [year = "", month = "", date = ""] = p.dateOfBirth.split("-");
      return Number(date) <= 12 ? { ...p, dateOfBirth: `${year}-${date}-${month}` } : p;
    },
  };
  const copies = Object.entries(CHANGES).flatMap(([how, change], k) =>
    people.slice(k * 40, (k + 1) * 40).map((original, n) => ({
      how,
      original,
      // Half of them enroll in another village.
      copy: {
        ...change(original),
        village: n % 2 === 0 ? original.village : original.village + 100,
      },
    })),
  );

  const keysFor = people.map((person) => new Set(keysOf(person)));
  function measure(everywhere: boolean, least = ALIKE) {
    let [right, wrong] = [0, 0];
    const missed: Record<string, number> = {};
    for (const { how, original, copy } of copies) {
      missed[how] ??= 0;
      const keys = everywhere ? searchKeysOf(copy) : [];
      for (const [n, person] of people.entries()) {
        const reached =
          copy.village === person.village || keys.some((key) => keysFor[n]?.has(key) === true);
        const alike = reached && likeness(copy, person) >= least;
        if (person === original) {
          if (alike) right++;
          else missed[how]++;
        } else if (alike) wrong++;
      }
    }
    return { recall: right / copies.length, precision: right / (right + wrong), missed };
  }

  it("finds them in their village and elsewhere, and prints how well", () => {
    const near = measure(false);
    const hybrid = measure(true);
    // registry-svc flags from here; below, a person looks before they are verified.
    const flagged = measure(true, 90);
    const percent = (share: number) => `${(100 * share).toFixed(1)}%`;
    const line = (name: string, { precision, recall }: typeof near) =>
      `  ${name.padEnd(34)} precision ${percent(precision).padStart(6)}   recall ${percent(recall).padStart(6)}`;
    process.stdout.write(
      [
        "",
        `Duplicates: ${String(copies.length)} among ${String(people.length)} people, half of them elsewhere`,
        line("by place alone, 75 and more", near),
        line("by place and lookups, 75 and more", hybrid),
        line("by place and lookups, 90 and more", flagged),
        ...Object.entries(hybrid.missed).map(
          ([how, n]) => `    missed, ${how}: ${String(n)} of 40`,
        ),
        "",
      ].join("\n"),
    );
    expect(near.recall).toBeLessThan(0.55);
    const { "two letters mistyped": mistyped, ...expected } = hybrid.missed;
    expect(Object.values(expected)).toEqual([0, 0, 0, 0, 0]);
    // With every name wrong, only those near are found: half of them live elsewhere.
    expect(mistyped).toBeLessThanOrEqual(20);
    // The others have nearly the same name and were born within a year: for a person to judge.
    expect(hybrid.precision).toBeGreaterThanOrEqual(0.8);
    expect(flagged.precision).toBeGreaterThanOrEqual(0.95);
  });
});
