import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MAX_AMOUNT,
  MoneyError,
  compare,
  convert,
  currency,
  fxRate,
  money,
  negate,
  inverseRate,
  rateFromDecimal,
  type CurrencyCode,
  type FxRate,
  type MoneyErrorCode,
} from "../src/index.ts";
import { currencyCode } from "./arbitraries.ts";

function expectCode(fn: () => unknown, code: MoneyErrorCode): void {
  expect(fn).toThrow(MoneyError);
  expect(fn).toThrow(expect.objectContaining({ code }));
}

const rate = (from: CurrencyCode, to: CurrencyCode, numerator: bigint, denominator: bigint) =>
  fxRate({ id: `rate_${from}_${to}`, from, to, numerator, denominator });

describe("convert: worked examples", () => {
  it.each([
    // [from, amount, to, numerator, denominator, expected minor units, rounding error]
    ["GBP", 5000n, "USD", 12734n, 10000n, 6367n, [0n, 1n]], // exactly 63.67
    ["GBP", 5000n, "USD", 127345n, 100000n, 6367n, [-1n, 4n]], // 6367.25 -> 6367
    ["GBP", 1n, "USD", 3n, 2n, 2n, [1n, 2n]], // 1.5 cents: a half rounds up
    ["GBP", -1n, "USD", 3n, 2n, -2n, [-1n, 2n]], // and away from zero when negative
    ["JPY", 1000n, "USD", 67n, 10000n, 670n, [0n, 1n]], // 0 -> 2 decimals
    ["USD", 100n, "UGX", 3700n, 1n, 3700n, [0n, 1n]], // 2 -> 0 decimals
    ["USD", 1n, "UGX", 3700n, 1n, 37n, [0n, 1n]],
    ["KES", 100n, "UGX", 57n, 2n, 29n, [1n, 2n]], // UGX 28.5 -> 29
    ["EUR", 1n, "JPY", 1n, 3n, 0n, [-1n, 300n]], // 1/300 yen rounds to zero
  ] as const)(
    "%s %s minor -> %s at %s/%s = %s",
    (from, amount, to, numerator, denominator, expected, [errNum, errDen]) => {
      const result = convert(money(amount, from), rate(from, to, numerator, denominator));
      expect(result.converted).toEqual(money(expected, to));
      expect(result.roundingError).toEqual({ numerator: errNum, denominator: errDen });
      expect(result.rateId).toBe(`rate_${from}_${to}`);
    },
  );

  it("is exact where a float is wrong: (2^53 + 1) x 1.5", () => {
    const amount = 2n ** 53n + 1n; // 9007199254740993 cents
    // Exact: 13510798882111489.5, which rounds half up to ...490.
    // Through a float, 2^53 + 1 becomes 2^53 first, giving ...488.
    expect(Number(amount) * 1.5).toBe(13510798882111488); // what floats would do
    const result = convert(money(amount, "USD"), rate("USD", "EUR", 3n, 2n));
    expect(result.converted.amount).toBe(13510798882111490n);
  });

  it("refuses an amount in the wrong currency for the rate", () => {
    expectCode(() => convert(money(1n, "USD"), rate("GBP", "USD", 1n, 1n)), "CURRENCY_MISMATCH");
  });

  it("throws OUT_OF_RANGE when the result cannot be stored", () => {
    expectCode(() => convert(money(MAX_AMOUNT, "GBP"), rate("GBP", "USD", 2n, 1n)), "OUT_OF_RANGE");
  });
});

describe("fxRate", () => {
  it.each([
    ["a zero numerator", { numerator: 0n }],
    ["a negative numerator", { numerator: -1n }],
    ["a zero denominator", { denominator: 0n }],
    ["a negative denominator", { denominator: -5n }],
    ["a non-bigint numerator", { numerator: 1.27 as unknown as bigint }],
    ["a numerator beyond BIGINT", { numerator: MAX_AMOUNT + 1n }],
    ["the same currency on both sides", { to: "GBP" as CurrencyCode }],
    ["an unknown currency", { to: "XYZ" as CurrencyCode }],
    ["an empty id", { id: "" }],
  ] as const)("rejects %s with INVALID_RATE", (_, override) => {
    expectCode(
      () =>
        fxRate({
          id: "rate_1",
          from: "GBP",
          to: "USD",
          numerator: 127n,
          denominator: 100n,
          ...override,
        }),
      "INVALID_RATE",
    );
  });

  it("keeps the ratio exactly as given, for the audit trail", () => {
    expect(rate("GBP", "USD", 12740n, 10000n)).toMatchObject({
      numerator: 12740n,
      denominator: 10000n,
    });
  });
});

describe("rateFromDecimal", () => {
  it("reads a decimal rate into a reduced integer ratio", () => {
    expect(rateFromDecimal("r1", "GBP", "USD", "1.27345")).toMatchObject({
      numerator: 25469n,
      denominator: 20000n,
    });
    expect(rateFromDecimal("r1", "GBP", "USD", "1.27345").id).toBe("r1");
    expect(rateFromDecimal("r2", "USD", "UGX", "3700")).toMatchObject({
      numerator: 3700n,
      denominator: 1n,
    });
    expect(rateFromDecimal("r3", "JPY", "USD", "0.0067")).toMatchObject({
      numerator: 67n,
      denominator: 10000n,
    });
  });

  it.each(["0", "0.000", "-1.2", "1,2", "1e3", "", "abc", ".5", "1."])("rejects %j", (input) => {
    expectCode(() => rateFromDecimal("r", "GBP", "USD", input), "INVALID_RATE");
  });
});

// --- properties ---------------------------------------------------------------

const pair = fc.tuple(currencyCode, currencyCode).filter(([a, b]) => a !== b);
// Up to 10^9 minor units x a rate up to 10^6 x 100 stays inside BIGINT, so these
// properties test rounding, not the (separately tested) OUT_OF_RANGE refusal.
const smallAmount = fc.bigInt({ min: -(10n ** 9n), max: 10n ** 9n });
const positive = fc.bigInt({ min: 1n, max: 1_000_000n });
const anyRate: fc.Arbitrary<FxRate> = fc
  .tuple(pair, positive, positive)
  .map(([[from, to], n, d]) => rate(from, to, n, d));

/** The exact result as a fraction N / D of target minor units. */
function exact(amount: bigint, r: FxRate): { n: bigint; d: bigint } {
  const fromScale = 10n ** BigInt(currency(r.from).minorUnits);
  const toScale = 10n ** BigInt(currency(r.to).minorUnits);
  return { n: amount * r.numerator * toScale, d: r.denominator * fromScale };
}

/** Independent reference for half-away-from-zero: floor((2|N| + D) / 2D), signed. */
function reference(n: bigint, d: bigint): bigint {
  const magnitude = (2n * (n < 0n ? -n : n) + d) / (2n * d);
  return n < 0n ? -magnitude : magnitude;
}

describe("inverseRate", () => {
  it("turns the ratio over exactly and keeps the id", () => {
    const rate = rateFromDecimal("r1", "USD", "KES", "130.269824");
    const inverse = inverseRate(rate);
    expect(inverse).toMatchObject({ id: "r1", from: "KES", to: "USD" });
    expect([inverse.numerator, inverse.denominator]).toEqual([rate.denominator, rate.numerator]);
    expect(inverseRate(inverse)).toEqual(rate);
  });
});

describe("convert: properties", () => {
  it("matches an independent reference implementation of half-up rounding", () => {
    fc.assert(
      fc.property(smallAmount, anyRate, (amount, r) => {
        const { n, d } = exact(amount, r);
        expect(convert(money(amount, r.from), r).converted.amount).toBe(reference(n, d));
      }),
    );
  });

  it("is never more than half a minor unit from the exact value", () => {
    fc.assert(
      fc.property(smallAmount, anyRate, (amount, r) => {
        const { n, d } = exact(amount, r);
        const q = convert(money(amount, r.from), r).converted.amount;
        const off = q * d - n;
        expect(2n * (off < 0n ? -off : off) <= d).toBe(true);
      }),
    );
  });

  it("reports the rounding error exactly, as a reduced fraction", () => {
    fc.assert(
      fc.property(smallAmount, anyRate, (amount, r) => {
        const { n, d } = exact(amount, r);
        const { converted, roundingError: e } = convert(money(amount, r.from), r);
        expect(e.denominator > 0n).toBe(true);
        expect(gcd(e.numerator, e.denominator)).toBe(1n);
        // converted - exact == error, cross-multiplied to stay in integers
        expect(e.numerator * d).toBe((converted.amount * d - n) * e.denominator);
      }),
    );
  });

  it("mirrors: converting -x gives -(converting x)", () => {
    fc.assert(
      fc.property(smallAmount, anyRate, (amount, r) => {
        const m = money(amount, r.from);
        expect(convert(negate(m), r).converted).toEqual(negate(convert(m, r).converted));
      }),
    );
  });

  it("is monotonic: a larger amount never converts to a smaller one", () => {
    fc.assert(
      fc.property(smallAmount, smallAmount, anyRate, (x, y, r) => {
        const [lo, hi] = x <= y ? [x, y] : [y, x];
        const a = convert(money(lo, r.from), r).converted;
        const b = convert(money(hi, r.from), r).converted;
        expect(compare(a, b) <= 0).toBe(true);
      }),
    );
  });

  it("stays exact across the whole range when the result fits", () => {
    const huge = fc.bigInt({ min: -MAX_AMOUNT, max: MAX_AMOUNT });
    fc.assert(
      fc.property(huge, positive, (amount, d) => {
        // GBP -> EUR (same decimals) at 1/d never grows the amount, so it always fits.
        const r = rate("GBP", "EUR", 1n, d);
        expect(convert(money(amount, "GBP"), r).converted.amount).toBe(reference(amount, d));
      }),
    );
  });
});

function gcd(a: bigint, b: bigint): bigint {
  let [x, y] = [a < 0n ? -a : a, b < 0n ? -b : b];
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}
