import { describe, expect, it } from "vitest";
import { lookupInput, normalise, type Country, type Kind } from "../src/fields.ts";

describe("a phone number", () => {
  it.each([
    ["KE", "0708 374 149", "+254708374149"],
    ["KE", "+254 (708) 374-149", "+254708374149"],
    ["KE", "254708374149", "+254708374149"],
    ["KE", "00254110374149", "+254110374149"],
    ["KE", "708374149", "+254708374149"],
    ["UG", "0772123456", "+256772123456"],
    ["TZ", "0612345678", "+255612345678"],
    ["MW", "0991234567", "+265991234567"],
    ["BW", "71234567", "+26771234567"],
  ] as const)("%s %s is written %s", (country, typed, written) => {
    expect(normalise("phone", typed, country)).toBe(written);
  });

  it.each([
    ["KE", "+256772123456"],
    ["KE", "07083741"],
    ["KE", "07083741499"],
    ["UG", "0312123456"],
    ["BW", "3912345"],
    ["KE", "0708x374149"],
    ["KE", ""],
  ] as const)("%s %s is refused", (country, typed) => {
    expect(normalise("phone", typed, country)).toBeUndefined();
  });
});

it.each([
  ["national_id", "KE", " 1234 5678 ", "12345678"],
  ["national_id", "UG", "cm90001234abcd", "CM90001234ABCD"],
  ["national_id", "TZ", "19900101-12345-00001-23", "19900101123450000123"],
  ["national_id", "MW", "ab12cd34", "AB12CD34"],
  ["national_id", "BW", "123419876", "123419876"],
  ["account", "MW", "1000-2345 678", "10002345678"],
  ["full_name", "KE", "  Wanjiku \t Njeri ", "Wanjiku Njeri"],
  ["full_name", "KE", "Amélie", "Amélie"],
  ["date_of_birth", "KE", "1990-02-28", "1990-02-28"],
  ["gps", "KE", "-1.28638912, 36.817223", "-1.286389,36.817223"],
] as const)("a %s of %s: %s is written %s", (kind, country, typed, written) => {
  expect(normalise(kind, typed, country)).toBe(written);
});

it.each<[Kind, Country, string]>([
  ["national_id", "KE", "CM90001234ABCD"],
  ["national_id", "UG", "12345678"],
  ["account", "KE", "12"],
  ["account", "KE", "1234/5678"],
  ["full_name", "KE", "1234"],
  ["full_name", "KE", "Ana\u0000Bee"],
  ["date_of_birth", "KE", "1990-02-30"],
  ["date_of_birth", "KE", "28/02/1990"],
  ["date_of_birth", "KE", "1890-01-01"],
  ["date_of_birth", "KE", "2990-01-01"],
  ["gps", "KE", "91,36"],
  ["gps", "KE", "-1.28,181"],
  ["gps", "KE", "Nairobi"],
])("not a %s of %s: %s", (kind, country, typed) => {
  expect(normalise(kind, typed, country)).toBeUndefined();
});

it("takes one ID number in two countries for two people, and one phone for one", () => {
  const inputs = (kind: Kind) =>
    (["KE", "BW"] as const).map((country) => lookupInput(kind, "123456789", country));
  expect(new Set(inputs("national_id")).size).toBe(2);
  expect(new Set(inputs("account")).size).toBe(2);
  expect(new Set(inputs("phone")).size).toBe(1);
});
