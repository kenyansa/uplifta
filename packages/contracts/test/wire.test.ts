import fc from "fast-check";
import { CURRENCY_CODES, MAX_AMOUNT, money, type Money } from "@uplifta/money";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  accountCode,
  moneyWire,
  payoutCountry,
  sha256Hex,
  token,
  traceId,
  uuidV7,
  uuidV7String,
} from "../src/index.ts";

describe("moneyWire (ADR-0003 §8)", () => {
  it("decodes the wire form into Money and encodes it back", () => {
    const decoded = z.decode(moneyWire, { amount_minor: "5000", currency: "GBP" });
    expect(decoded).toEqual(money(5000n, "GBP"));
    expect(z.encode(moneyWire, money(-7n, "UGX"))).toEqual({
      amount_minor: "-7",
      currency: "UGX",
    });
  });

  it("property: encode then decode returns the same Money, across the BIGINT range", () => {
    const anyMoney = fc
      .tuple(fc.bigInt({ min: -MAX_AMOUNT, max: MAX_AMOUNT }), fc.constantFrom(...CURRENCY_CODES))
      .map(([amount, currency]) => money(amount, currency));
    fc.assert(
      fc.property(anyMoney, (m: Money) => {
        expect(z.decode(moneyWire, z.encode(moneyWire, m))).toEqual(m);
      }),
    );
  });

  it.each([
    ["a JSON number (floats lose precision)", { amount_minor: 5000, currency: "GBP" }],
    ["a decimal string", { amount_minor: "50.00", currency: "GBP" }],
    ["a non-canonical string", { amount_minor: "05000", currency: "GBP" }],
    ["an unknown currency", { amount_minor: "5000", currency: "XYZ" }],
    ["an amount beyond BIGINT", { amount_minor: (MAX_AMOUNT + 1n).toString(), currency: "GBP" }],
    ["an extra field", { amount_minor: "5000", currency: "GBP", note: "x" }],
    ["a missing currency", { amount_minor: "5000" }],
  ])("rejects %s", (_, input) => {
    expect(moneyWire.safeParse(input).success).toBe(false);
  });
});

describe("token (vault tokens instead of PII, §5.5)", () => {
  const phoneToken = token("phone");

  it("accepts a token of the right kind", () => {
    expect(phoneToken.safeParse("tok_phone_8f3a9c2b1d").success).toBe(true);
  });

  it.each([
    ["a raw phone number", "+254712345678"],
    ["a token of another kind", "tok_national_id_8f3a9c2b1d"],
    ["a too-short token", "tok_phone_ab"],
    ["an empty string", ""],
  ])("rejects %s", (_, value) => {
    expect(phoneToken.safeParse(value).success).toBe(false);
  });
});

describe("identifiers and codes", () => {
  it("uuidV7String accepts only UUIDv7", () => {
    expect(uuidV7String.safeParse(uuidV7()).success).toBe(true);
    expect(uuidV7String.safeParse("3f2504e0-4f89-41d3-9a0c-0305e82c3301").success).toBe(false);
  });

  it("traceId is 32 lower-case hex digits and not all zero", () => {
    expect(traceId.safeParse("4bf92f3577b34da6a3ce929d0e0e4736").success).toBe(true);
    expect(traceId.safeParse("0".repeat(32)).success).toBe(false);
    expect(traceId.safeParse("4BF92F3577B34DA6A3CE929D0E0E4736").success).toBe(false);
  });

  it("accountCode follows the ledger's naming (§7 LED-2)", () => {
    for (const ok of [
      "gateway_receivable:GBP",
      "programme_fund:kenya-siaya-2027",
      "rail_float:mpesa-ke:KES",
      "fx_rounding",
    ]) {
      expect(accountCode.safeParse(ok).success).toBe(true);
    }
    for (const bad of ["", "Gateway:GBP", "fund::x", "a b"]) {
      expect(accountCode.safeParse(bad).success).toBe(false);
    }
  });

  it("payoutCountry is one of the five payout countries (D5)", () => {
    expect(payoutCountry.options).toEqual(["KE", "UG", "TZ", "MW", "BW"]);
  });

  it("sha256Hex is 64 lower-case hex digits", () => {
    expect(sha256Hex.safeParse("a".repeat(64)).success).toBe(true);
    expect(sha256Hex.safeParse("a".repeat(63)).success).toBe(false);
  });
});
