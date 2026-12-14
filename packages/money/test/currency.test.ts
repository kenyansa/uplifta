import { describe, expect, it } from "vitest";
import {
  CURRENCY_CODES,
  DONOR_CURRENCIES,
  MoneyError,
  PAYOUT_CURRENCIES,
  currency,
  isCurrencyCode,
} from "../src/index.ts";

// CLAUDE.md §5.1, copied by hand on purpose: if the spec and the registry
// drift apart, this test fails.
const spec = {
  donor: { USD: 2, GBP: 2, EUR: 2, JPY: 0, CAD: 2, AUD: 2, CHF: 2, KES: 2 },
  payout: { KES: 2, UGX: 0, TZS: 2, MWK: 2, BWP: 2 },
} as const;

describe("currency registry", () => {
  it("has exactly the donor currencies in §5.1, with their minor units", () => {
    expect(Object.fromEntries(DONOR_CURRENCIES.map((c) => [c, currency(c).minorUnits]))).toEqual(
      spec.donor,
    );
  });

  it("has exactly the payout currencies in §5.1, with their minor units", () => {
    expect(Object.fromEntries(PAYOUT_CURRENCIES.map((c) => [c, currency(c).minorUnits]))).toEqual(
      spec.payout,
    );
  });

  it("knows no currency outside §5.1", () => {
    expect([...CURRENCY_CODES].sort()).toEqual(
      [...new Set([...Object.keys(spec.donor), ...Object.keys(spec.payout)])].sort(),
    );
  });

  it("marks KES as both a donor and a payout currency", () => {
    expect(currency("KES")).toMatchObject({ donor: true, payout: true });
  });

  it("recognises known codes only, case-sensitively", () => {
    expect(isCurrencyCode("GBP")).toBe(true);
    expect(isCurrencyCode("gbp")).toBe(false);
    expect(isCurrencyCode("XYZ")).toBe(false);
    expect(isCurrencyCode("toString")).toBe(false);
  });

  it("throws UNKNOWN_CURRENCY for an unknown code", () => {
    expect(() => currency("XYZ")).toThrow(MoneyError);
    expect(() => currency("XYZ")).toThrow(expect.objectContaining({ code: "UNKNOWN_CURRENCY" }));
  });
});
