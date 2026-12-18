// The app's own checks against the vault's, which decide when records are sent.
import { uuidV7String } from "@uplifta/contracts";
import { describe, expect, it } from "vitest";
import { normalise } from "../../../services/vault-svc/src/fields.ts";
import { isBirthDate, isHouseholdSize, isName, isNationalId } from "../src/checks.ts";
import { newId } from "../src/ids.ts";
import { CHOICES, SPOKEN, STATEMENTS, TEXTS } from "../src/text.ts";

describe("a value is refused on the phone if the vault would refuse it", () => {
  it.each([
    "1234567",
    "12345678",
    "12 345-678",
    "123456789",
    "1234567890",
    "cm12345678abcd",
    "CX12345678ABCD",
    "19900101123456789012",
    "ABCD1234",
    "abcd12 34",
    "",
    "12a",
  ])("as an ID number: %j", (typed) => {
    for (const country of ["KE", "UG", "TZ", "MW", "BW"] as const) {
      expect(isNationalId(typed, country), country).toBe(
        normalise("national_id", typed, country) !== undefined,
      );
    }
  });

  it.each(["1961-02-28", "1961-02-29", "2960-01-01", "1899-12-31", "28/02/1961", "", "1961-2-8"])(
    "as a birth date: %j",
    (typed) => {
      expect(isBirthDate(typed)).toBe(normalise("date_of_birth", typed, "KE") !== undefined);
    },
  );

  it.each(["Achieng Odhiambo", "  Ng'ang'a ", "Ñandú", "1234", "--", "", "A\nB"])(
    "as a name: %j",
    (typed) => {
      expect(isName(typed)).toBe(normalise("full_name", typed, "KE") !== undefined);
    },
  );
});

it("takes household sizes the registry takes", () => {
  expect(["1", "50", " 7"].map(isHouseholdSize)).toEqual([true, true, true]);
  expect(["0", "51", "2.5", "-1", "", "x"].map(isHouseholdSize)).not.toContain(true);
});

it("makes ids the services take, in order of time", () => {
  const ids = Array.from({ length: 50 }, (_, n) => newId(1_797_600_000_000 + n));
  for (const id of ids) expect(uuidV7String.safeParse(id).success, id).toBe(true);
  expect([...ids].sort()).toEqual(ids);
  expect(new Set(ids).size).toBe(50);
});

it("says everything in both languages, and something in every one that is spoken", () => {
  const { en, sw } = TEXTS;
  // The name of the app, and what is the same in both.
  const same = Object.keys(en).filter(
    (key) =>
      typeof en[key as keyof typeof en] === "string" &&
      en[key as keyof typeof en] === sw[key as keyof typeof sw],
  );
  expect(same).toEqual(["appName", "pin"]);
  for (const language of Object.keys(CHOICES)) expect(STATEMENTS[language]).toBeTruthy();
  for (const language of new Set(Object.values(SPOKEN).flat())) {
    expect(TEXTS[language].save).toBeTruthy();
  }
});
