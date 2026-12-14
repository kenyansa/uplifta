import type { CurrencyCode } from "./currency.ts";
import { MoneyError } from "./errors.ts";
import { money, type Money } from "./money.ts";

/** Throws CURRENCY_MISMATCH unless both amounts are in the same currency. */
export function assertSameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new MoneyError(
      "CURRENCY_MISMATCH",
      `Cannot combine ${a.currency} with ${b.currency}; convert first`,
    );
  }
}

export function add(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return money(a.amount + b.amount, a.currency);
}

export function subtract(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return money(a.amount - b.amount, a.currency);
}

export function negate(m: Money): Money {
  return money(-m.amount, m.currency);
}

/**
 * Multiplies by a whole number, e.g. a transfer amount by a count of
 * beneficiaries. There is deliberately no way to multiply money by a
 * fraction: use `allocate` to split and `convert` to change currency.
 */
export function multiply(m: Money, factor: bigint): Money {
  if (typeof factor !== "bigint") {
    throw new MoneyError("INVALID_AMOUNT", `Factor must be a bigint whole number`);
  }
  return money(m.amount * factor, m.currency);
}

/** Adds a list. The currency is named so an empty list still has one. */
export function sum(items: readonly Money[], code: CurrencyCode): Money {
  let total = money(0n, code);
  for (const item of items) total = add(total, item);
  return total;
}

/** -1, 0 or 1. Throws CURRENCY_MISMATCH: amounts in different currencies have no order. */
export function compare(a: Money, b: Money): -1 | 0 | 1 {
  assertSameCurrency(a, b);
  return a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0;
}

/** Throws CURRENCY_MISMATCH rather than answering false: comparing GBP with USD is a bug. */
export function equals(a: Money, b: Money): boolean {
  return compare(a, b) === 0;
}

export function isZero(m: Money): boolean {
  return m.amount === 0n;
}

export function isPositive(m: Money): boolean {
  return m.amount > 0n;
}

export function isNegative(m: Money): boolean {
  return m.amount < 0n;
}
