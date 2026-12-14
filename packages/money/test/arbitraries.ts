// fast-check generators shared by the property tests.
import fc from "fast-check";
import { CURRENCY_CODES, MAX_AMOUNT, money, type CurrencyCode, type Money } from "../src/index.ts";

export const currencyCode: fc.Arbitrary<CurrencyCode> = fc.constantFrom(...CURRENCY_CODES);

/** Amounts across the whole allowed range, biased towards everyday sizes and edges. */
export const amount: fc.Arbitrary<bigint> = fc.oneof(
  fc.bigInt({ min: -1_000_000n, max: 1_000_000n }),
  fc.bigInt({ min: -MAX_AMOUNT, max: MAX_AMOUNT }),
  fc.constantFrom(0n, 1n, -1n, MAX_AMOUNT, -MAX_AMOUNT, 2n ** 53n + 1n),
);

export const nonNegativeAmount: fc.Arbitrary<bigint> = amount.map((a) => (a < 0n ? -a : a));

export const anyMoney: fc.Arbitrary<Money> = fc
  .tuple(amount, currencyCode)
  .map(([a, c]) => money(a, c));

export function moneyIn(code: CurrencyCode, amounts = amount): fc.Arbitrary<Money> {
  return amounts.map((a) => money(a, code));
}
