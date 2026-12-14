import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MAX_AMOUNT,
  MoneyError,
  format,
  fromMinor,
  money,
  parse,
  toDecimalString,
  toMinorString,
  type CurrencyCode,
  type MoneyErrorCode,
} from "../src/index.ts";
import { anyMoney, currencyCode } from "./arbitraries.ts";

function expectCode(fn: () => unknown, code: MoneyErrorCode): void {
  expect(fn).toThrow(MoneyError);
  expect(fn).toThrow(expect.objectContaining({ code }));
}

describe("money()", () => {
  it("holds an amount in minor units and a currency", () => {
    expect(money(5000n, "GBP")).toEqual({ amount: 5000n, currency: "GBP" });
  });

  it("is immutable", () => {
    const m = money(1n, "USD");
    expect(Object.isFrozen(m)).toBe(true);
  });

  it("rejects an unknown currency", () => {
    expectCode(() => money(1n, "XYZ" as CurrencyCode), "UNKNOWN_CURRENCY");
  });

  it("rejects a non-bigint amount, even a whole number", () => {
    expectCode(() => money(5000 as unknown as bigint, "GBP"), "INVALID_AMOUNT");
    expectCode(() => money(0.1 as unknown as bigint, "GBP"), "INVALID_AMOUNT");
  });

  it("accepts the Postgres BIGINT range, symmetric so negation cannot overflow", () => {
    expect(MAX_AMOUNT).toBe(2n ** 63n - 1n);
    expect(money(MAX_AMOUNT, "GBP").amount).toBe(MAX_AMOUNT);
    expect(money(-MAX_AMOUNT, "GBP").amount).toBe(-MAX_AMOUNT);
    expectCode(() => money(MAX_AMOUNT + 1n, "GBP"), "OUT_OF_RANGE");
    expectCode(() => money(-MAX_AMOUNT - 1n, "GBP"), "OUT_OF_RANGE");
  });
});

describe("wire format: fromMinor / toMinorString (ADR-0003 §8)", () => {
  it("reads a canonical string of minor units", () => {
    expect(fromMinor("5000", "GBP")).toEqual(money(5000n, "GBP"));
    expect(fromMinor("-5", "KES")).toEqual(money(-5n, "KES"));
    expect(fromMinor("0", "JPY")).toEqual(money(0n, "JPY"));
  });

  it.each(["", " 5", "5 ", "+5", "05", "-0", "5.0", "1e3", "0x10", "--5", "١٢"])(
    "rejects non-canonical %j",
    (input) => {
      expectCode(() => fromMinor(input, "GBP"), "INVALID_AMOUNT");
    },
  );

  it("rejects values outside the BIGINT range", () => {
    expectCode(() => fromMinor((MAX_AMOUNT + 1n).toString(), "GBP"), "OUT_OF_RANGE");
  });

  it("round-trips every amount exactly", () => {
    fc.assert(
      fc.property(anyMoney, (m) => {
        expect(fromMinor(toMinorString(m), m.currency)).toEqual(m);
      }),
    );
  });
});

describe("parse (decimal string in major units)", () => {
  it.each([
    ["50.00", "GBP", 5000n],
    ["50", "GBP", 5000n],
    ["50.5", "GBP", 5050n],
    ["0.01", "USD", 1n],
    ["-12.34", "EUR", -1234n],
    ["007.50", "GBP", 750n],
    ["-0.00", "GBP", 0n],
    ["1000", "JPY", 1000n],
    ["10000", "UGX", 10000n],
    ["3000.00", "KES", 300000n],
  ] as const)("parses %j %s as %s minor units", (input, code, expected) => {
    expect(parse(input, code)).toEqual(money(expected, code));
  });

  it.each([
    ["1000.5", "JPY"],
    ["1000.0", "JPY"],
    ["10000.5", "UGX"],
    ["10000.00", "UGX"],
    ["1.234", "GBP"],
    ["0.001", "USD"],
  ] as const)("rejects %j %s: more decimals than the currency allows", (input, code) => {
    expectCode(() => parse(input, code), "TOO_MANY_DECIMALS");
  });

  it.each([
    "",
    "abc",
    "1,000.00",
    "1 000",
    "1_000",
    "1e3",
    " 50",
    "50 ",
    "+5",
    ".5",
    "5.",
    "--5",
    "0x10",
    "Infinity",
    "NaN",
    "５",
  ])("rejects malformed %j", (input) => {
    expectCode(() => parse(input, "GBP"), "INVALID_AMOUNT");
  });

  it("rejects amounts outside the BIGINT range", () => {
    expectCode(() => parse("92233720368547758.08", "GBP"), "OUT_OF_RANGE");
    expect(parse("92233720368547758.07", "GBP").amount).toBe(MAX_AMOUNT);
  });

  it("property: JPY and UGX reject any decimal part", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<CurrencyCode>("JPY", "UGX"),
        fc.bigInt({ min: 0n, max: 10n ** 15n }),
        fc.stringMatching(/^[0-9]{1,6}$/),
        (code, whole, decimals) => {
          expectCode(() => parse(`${whole.toString()}.${decimals}`, code), "TOO_MANY_DECIMALS");
        },
      ),
    );
  });

  it("property: any currency rejects one decimal more than it allows", () => {
    fc.assert(
      fc.property(currencyCode, fc.bigInt({ min: 0n, max: 10n ** 12n }), (code, whole) => {
        const tooMany = "1".repeat(digitsOf(code) + 1);
        expectCode(() => parse(`${whole.toString()}.${tooMany}`, code), "TOO_MANY_DECIMALS");
      }),
    );
  });

  it("property: parse(toDecimalString(m)) returns m", () => {
    fc.assert(
      fc.property(anyMoney, (m) => {
        expect(parse(toDecimalString(m), m.currency)).toEqual(m);
      }),
    );
  });
});

function digitsOf(code: CurrencyCode): number {
  return toDecimalString(money(0n, code)).split(".")[1]?.length ?? 0;
}

describe("toDecimalString", () => {
  it.each([
    [5000n, "GBP", "50.00"],
    [5n, "GBP", "0.05"],
    [-5n, "GBP", "-0.05"],
    [-1234n, "EUR", "-12.34"],
    [0n, "USD", "0.00"],
    [1000n, "JPY", "1000"],
    [-7n, "UGX", "-7"],
    [MAX_AMOUNT, "GBP", "92233720368547758.07"],
  ] as const)("%s %s -> %j", (amount, code, expected) => {
    expect(toDecimalString(money(amount, code))).toBe(expected);
  });
});

describe("format (for display, always with the currency code)", () => {
  const plain = (s: string) => s.replace(/\s/g, " ");

  it.each([
    [5000n, "GBP", "GBP 50.00"],
    [300000n, "KES", "KES 3,000.00"],
    [1000n, "JPY", "JPY 1,000"],
    [1000000n, "UGX", "UGX 1,000,000"],
    [-1234n, "EUR", "-EUR 12.34"],
  ] as const)("%s %s -> %j", (amount, code, expected) => {
    expect(plain(format(money(amount, code), "en-GB"))).toBe(expected);
  });

  it("shows the registry's decimals even where ICU disagrees", () => {
    // Some ICU data gives UGX two decimals; ours has none (§5.1).
    expect(plain(format(money(2500n, "UGX"), "en-GB"))).toBe("UGX 2,500");
  });

  it("formats exactly beyond 2^53, without going through a float", () => {
    expect(plain(format(money(MAX_AMOUNT, "GBP"), "en-GB"))).toBe("GBP 92,233,720,368,547,758.07");
  });

  it("supports Swahili, with the code and the exact digits", () => {
    const text = plain(format(money(300050n, "KES"), "sw"));
    expect(text).toContain("KES");
    expect(text.replace(/[^0-9]/g, "")).toBe("300050");
  });

  it("property: every currency always shows its code", () => {
    fc.assert(
      fc.property(anyMoney, (m) => {
        expect(format(m, "en-GB")).toContain(m.currency);
      }),
    );
  });
});
