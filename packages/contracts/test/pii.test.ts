import { describe, expect, it } from "vitest";
import { findSensitiveKeys, isSensitiveKey } from "../src/index.ts";

// The one list of PII and secret field names. The logger redacts these and
// event payloads may not contain them (CLAUDE.md §5.5).
describe("isSensitiveKey", () => {
  it.each([
    "phone",
    "phoneNumber",
    "PHONE_NUMBER",
    "beneficiary_phone",
    "msisdn",
    "national_id",
    "nationalId",
    "national-id-number",
    "id_number",
    "nin",
    "full_name",
    "firstName",
    "last_name",
    "surname",
    "account_name",
    "date_of_birth",
    "dob",
    "gps",
    "latitude",
    "email",
    "donorEmail",
    "card_number",
    "pan",
    "cvv",
    "password",
    "dbPassword",
    "client_secret",
    "apiKey",
    "authorization",
    "cookie",
    "token",
    "access_token",
    "pin",
  ])("treats %j as sensitive", (key) => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each([
    "name", // queue, service and programme names
    "phone_token", // vault tokens are what we are meant to log
    "national_id_token",
    "beneficiary_id",
    "trace_id",
    "span",
    "company",
    "amount_minor",
    "currency",
    "status",
    "service",
  ])("does not treat %j as sensitive", (key) => {
    expect(isSensitiveKey(key)).toBe(false);
  });
});

describe("findSensitiveKeys", () => {
  it("returns the path of every sensitive key, at any depth and in arrays", () => {
    expect(
      findSensitiveKeys({
        donation_id: "d1",
        donor: { email: "x", phone_token: "tok_phone_1" },
        lines: [{ account: "a" }, { card_number: "y" }],
      }),
    ).toEqual(["donor.email", "lines[1].card_number"]);
  });

  it("returns nothing for clean values and non-objects", () => {
    expect(findSensitiveKeys({ amount_minor: "5000", currency: "GBP" })).toEqual([]);
    expect(findSensitiveKeys("phone")).toEqual([]);
    expect(findSensitiveKeys(null)).toEqual([]);
  });

  it("survives cycles", () => {
    const a: Record<string, unknown> = {};
    a["self"] = a;
    a["pin"] = "1";
    expect(findSensitiveKeys(a)).toEqual(["pin"]);
  });
});
