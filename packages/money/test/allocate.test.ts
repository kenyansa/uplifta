import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MoneyError, allocate, money, negate, sum, type Money } from "../src/index.ts";
import { anyMoney } from "./arbitraries.ts";

const gbp = (amount: bigint) => money(amount, "GBP");
const amounts = (parts: Money[]) => parts.map((p) => p.amount);

/** Ratios: 1 to 12 non-negative weights with at least one positive. */
const ratios = fc
  .array(fc.bigInt({ min: 0n, max: 1_000_000n }), { minLength: 1, maxLength: 12 })
  .filter((rs) => rs.some((r) => r > 0n));

const total = (rs: readonly bigint[]) => rs.reduce((a, b) => a + b, 0n);

describe("allocate", () => {
  it.each([
    [10000n, [1n, 1n, 1n], [3334n, 3333n, 3333n]],
    [10n, [1n, 1n, 1n], [4n, 3n, 3n]],
    [5n, [3n, 7n], [2n, 3n]], // exact 1.5 and 3.5: the tie goes to the earlier part
    [100n, [0n, 1n], [0n, 100n]],
    [7n, [1n], [7n]],
    [0n, [2n, 5n], [0n, 0n]],
    [-10n, [1n, 1n, 1n], [-4n, -3n, -3n]],
  ] as const)("splits %s by [%s] into [%s]", (amount, rs, expected) => {
    expect(amounts(allocate(gbp(amount), rs))).toEqual(expected);
  });

  it("keeps the currency", () => {
    expect(allocate(money(1001n, "UGX"), [1n, 1n]).map((p) => p.currency)).toEqual(["UGX", "UGX"]);
  });

  it.each([
    ["no ratios", []],
    ["all zero", [0n, 0n]],
    ["a negative ratio", [-1n, 2n]],
    ["a non-bigint ratio", [1.5 as unknown as bigint, 1n]],
  ] as const)("rejects %s with INVALID_RATIOS", (_, rs) => {
    const call = () => allocate(gbp(100n), rs);
    expect(call).toThrow(MoneyError);
    expect(call).toThrow(expect.objectContaining({ code: "INVALID_RATIOS" }));
  });

  it("property: split-then-sum equals the original (no minor unit lost or created)", () => {
    fc.assert(
      fc.property(anyMoney, ratios, (m, rs) => {
        expect(sum(allocate(m, rs), m.currency)).toEqual(m);
      }),
    );
  });

  it("property: each part is within one minor unit of its exact share", () => {
    fc.assert(
      fc.property(anyMoney, ratios, (m, rs) => {
        const t = total(rs);
        allocate(m, rs).forEach((part, i) => {
          const error = part.amount * t - m.amount * (rs[i] ?? 0n);
          expect(error < t && error > -t).toBe(true);
        });
      }),
    );
  });

  it("property: one part per ratio, and a zero ratio always gets zero", () => {
    fc.assert(
      fc.property(anyMoney, ratios, (m, rs) => {
        const parts = allocate(m, rs);
        expect(parts).toHaveLength(rs.length);
        rs.forEach((r, i) => {
          if (r === 0n) expect(parts[i]?.amount).toBe(0n);
        });
      }),
    );
  });

  it("property: equal ratios get parts at most one minor unit apart", () => {
    fc.assert(
      fc.property(anyMoney, fc.integer({ min: 1, max: 50 }), (m, n) => {
        const parts = amounts(
          allocate(
            m,
            Array.from({ length: n }, () => 1n),
          ),
        );
        const max = parts.reduce((a, b) => (a > b ? a : b));
        const min = parts.reduce((a, b) => (a < b ? a : b));
        expect(max - min <= 1n).toBe(true);
      }),
    );
  });

  it("property: scaling every ratio by the same factor changes nothing", () => {
    fc.assert(
      fc.property(anyMoney, ratios, fc.bigInt({ min: 1n, max: 1000n }), (m, rs, k) => {
        expect(
          allocate(
            m,
            rs.map((r) => r * k),
          ),
        ).toEqual(allocate(m, rs));
      }),
    );
  });

  it("property: a negative amount splits as the mirror of the positive one", () => {
    fc.assert(
      fc.property(anyMoney, ratios, (m, rs) => {
        expect(allocate(negate(m), rs)).toEqual(allocate(m, rs).map(negate));
      }),
    );
  });
});
