import { expect, it } from "vitest";
import { jaroWinkler, nameScore } from "../src/names.ts";

it("knows the textbook values of Jaro-Winkler", () => {
  expect(jaroWinkler("martha", "marhta")).toBeCloseTo(0.9611, 4);
  expect(jaroWinkler("dixon", "dicksonx")).toBeCloseTo(0.8133, 4);
  expect(jaroWinkler("abc", "xyz")).toBe(0);
});

it.each([
  ["Wanjiku Njeri", "NJERI WANJIKU"],
  ["Ng'ang'a Kamau", "Nganga  Kamau"],
  ["Thérèse Phiri", "Therese Phiri"],
])("takes %s and %s for the same name", (a, b) => {
  expect(nameScore(a, b)).toBe(100);
});

it.each([
  ["Wanjiku Njeri Kamau", "Wanjiku Kamau"],
  ["Mohammed Hassan", "Muhammad Hassan"],
  ["Achieng Odhiambo", "Achien Odiambo"],
  ["Chikondi Banda", "Chikondi Bandah"],
])("lets %s and %s pass", (a, b) => {
  expect(nameScore(a, b)).toBeGreaterThanOrEqual(85);
  expect(nameScore(b, a)).toBe(nameScore(a, b));
});

it.each([
  ["Otieno Owuor", "Atieno Owuor"],
  ["Achieng Odhiambo", "Grace Odhiambo"],
  ["Wanjiku Njeri", "Wanjiku"],
  ["Amina Banda", "Hassan Mwangi"],
  ["Amina Banda", "..."],
])("does not let %s and %s pass", (a, b) => {
  expect(nameScore(a, b)).toBeLessThan(85);
});
