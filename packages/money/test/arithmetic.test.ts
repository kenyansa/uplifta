import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MAX_AMOUNT,
  MoneyError,
  add,
  compare,
  equals,
  isNegative,
  isPositive,
  isZero,
  money,
  multiply,
  negate,
  subtract,
  sum,
  type Money,
} from "../src/index.ts";
import { anyMoney, currencyCode, moneyIn } from "./arbitraries.ts";

const gbp = (amount: bigint) => money(amount, "GBP");
const small = fc.bigInt({ min: -(10n ** 15n), max: 10n ** 15n });

const binaryOps: [string, (a: Money, b: Money) => unknown][] = [
  ["add", add],
  ["subtract", subtract],
  ["compare", compare],
  ["equals", equals],
  ["sum", (a, b) => sum([a, b], a.currency)],
];

describe("mixing currencies throws", () => {
  it.each(binaryOps)("%s(GBP, USD) throws CURRENCY_MISMATCH", (_, op) => {
    const call = () => op(gbp(1n), money(1n, "USD"));
    expect(call).toThrow(MoneyError);
    expect(call).toThrow(expect.objectContaining({ code: "CURRENCY_MISMATCH" }));
  });

  it("property: every binary operation throws for every pair of different currencies", () => {
    const distinctPair = fc.tuple(currencyCode, currencyCode).filter(([a, b]) => a !== b);
    fc.assert(
      fc.property(distinctPair, small, small, ([ca, cb], x, y) => {
        for (const [, op] of binaryOps) {
          expect(() => op(money(x, ca), money(y, cb))).toThrow(
            expect.objectContaining({ code: "CURRENCY_MISMATCH" }),
          );
        }
      }),
    );
  });

  it("sum refuses a list in a different currency from the one named", () => {
    expect(() => sum([gbp(1n)], "USD")).toThrow(
      expect.objectContaining({ code: "CURRENCY_MISMATCH" }),
    );
  });
});

describe("add, subtract, negate", () => {
  it("adds and subtracts minor units exactly", () => {
    expect(add(gbp(1005n), gbp(2995n))).toEqual(gbp(4000n));
    expect(subtract(gbp(1000n), gbp(1001n))).toEqual(gbp(-1n));
    expect(negate(gbp(5n))).toEqual(gbp(-5n));
    expect(negate(gbp(0n))).toEqual(gbp(0n));
  });

  it("is exact where floats are not (0.1 + 0.2)", () => {
    expect(add(gbp(10n), gbp(20n))).toEqual(gbp(30n));
  });

  it("is exact beyond 2^53", () => {
    const big = gbp(2n ** 53n);
    expect(add(big, gbp(1n)).amount).toBe(2n ** 53n + 1n);
  });

  it("throws OUT_OF_RANGE instead of overflowing", () => {
    expect(() => add(gbp(MAX_AMOUNT), gbp(1n))).toThrow(
      expect.objectContaining({ code: "OUT_OF_RANGE" }),
    );
    expect(() => subtract(gbp(-MAX_AMOUNT), gbp(1n))).toThrow(
      expect.objectContaining({ code: "OUT_OF_RANGE" }),
    );
  });

  it("negates every valid amount (the range is symmetric)", () => {
    fc.assert(
      fc.property(anyMoney, (m) => {
        expect(negate(negate(m))).toEqual(m);
        expect(add(m, negate(m)).amount).toBe(0n);
      }),
    );
  });

  it("property: commutative, and subtracting undoes adding", () => {
    fc.assert(
      fc.property(currencyCode, small, small, (code, x, y) => {
        const a = money(x, code);
        const b = money(y, code);
        expect(add(a, b)).toEqual(add(b, a));
        expect(subtract(add(a, b), b)).toEqual(a);
      }),
    );
  });
});

describe("multiply", () => {
  it("multiplies by a whole number", () => {
    expect(multiply(money(300000n, "KES"), 500n)).toEqual(money(150000000n, "KES"));
    expect(multiply(gbp(7n), 0n)).toEqual(gbp(0n));
    expect(multiply(gbp(7n), -2n)).toEqual(gbp(-14n));
  });

  it("refuses a non-bigint factor: there is no multiplying money by a float", () => {
    expect(() => multiply(gbp(100n), 1.5 as unknown as bigint)).toThrow(
      expect.objectContaining({ code: "INVALID_AMOUNT" }),
    );
    expect(() => multiply(gbp(100n), 2 as unknown as bigint)).toThrow(
      expect.objectContaining({ code: "INVALID_AMOUNT" }),
    );
  });

  it("throws OUT_OF_RANGE instead of overflowing", () => {
    expect(() => multiply(gbp(MAX_AMOUNT), 2n)).toThrow(
      expect.objectContaining({ code: "OUT_OF_RANGE" }),
    );
  });

  it("property: multiply(m, n) equals adding m n times", () => {
    fc.assert(
      fc.property(moneyIn("UGX", small), fc.bigInt({ min: 0n, max: 20n }), (m, n) => {
        let total = money(0n, m.currency);
        for (let i = 0n; i < n; i++) total = add(total, m);
        expect(multiply(m, n)).toEqual(total);
      }),
    );
  });
});

describe("sum", () => {
  it("is zero for an empty list, in the named currency", () => {
    expect(sum([], "JPY")).toEqual(money(0n, "JPY"));
  });

  it("adds a list exactly", () => {
    expect(sum([gbp(1n), gbp(2n), gbp(3n)], "GBP")).toEqual(gbp(6n));
  });
});

describe("compare and predicates", () => {
  it("orders amounts", () => {
    expect(compare(gbp(1n), gbp(2n))).toBe(-1);
    expect(compare(gbp(2n), gbp(2n))).toBe(0);
    expect(compare(gbp(3n), gbp(2n))).toBe(1);
    expect(equals(gbp(2n), gbp(2n))).toBe(true);
    expect(equals(gbp(2n), gbp(3n))).toBe(false);
  });

  it("classifies sign", () => {
    expect([isZero(gbp(0n)), isPositive(gbp(0n)), isNegative(gbp(0n))]).toEqual([
      true,
      false,
      false,
    ]);
    expect([isZero(gbp(1n)), isPositive(gbp(1n)), isNegative(gbp(1n))]).toEqual([
      false,
      true,
      false,
    ]);
    expect([isZero(gbp(-1n)), isPositive(gbp(-1n)), isNegative(gbp(-1n))]).toEqual([
      false,
      false,
      true,
    ]);
  });

  it("property: compare is antisymmetric and agrees with equals", () => {
    fc.assert(
      fc.property(currencyCode, small, small, (code, x, y) => {
        const a = money(x, code);
        const b = money(y, code);
        // Sum, not negation: -compare(b, a) would be -0 when equal.
        expect(compare(a, b) + compare(b, a)).toBe(0);
        expect(compare(a, b) === 0).toBe(equals(a, b));
      }),
    );
  });
});
