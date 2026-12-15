import { assertSameCurrency } from "./arithmetic.ts";
import { currency, isCurrencyCode, minorUnitScale, type CurrencyCode } from "./currency.ts";
import { MoneyError } from "./errors.ts";
import { MAX_AMOUNT, money, type Money } from "./money.ts";

/**
 * An exchange-rate snapshot (ADR-0003 §7): 1 unit of `from` is worth
 * `numerator / denominator` units of `to`. Integers only, stored as BIGINT,
 * and every conversion records the `id`.
 */
export interface FxRate {
  readonly id: string;
  readonly from: CurrencyCode;
  readonly to: CurrencyCode;
  readonly numerator: bigint;
  readonly denominator: bigint;
}

/** An exact fraction, always reduced, with a positive denominator. */
export interface Ratio {
  readonly numerator: bigint;
  readonly denominator: bigint;
}

export interface Conversion {
  readonly converted: Money;
  readonly rateId: string;
  /**
   * converted - exact value, in minor units of the target currency, as an
   * exact fraction between -1/2 and 1/2. For one conversion it is a fraction
   * of a minor unit, so it is recorded, not booked; whole-unit differences
   * for `fx_rounding` arise when a converted total is split (see `allocate`).
   */
  readonly roundingError: Ratio;
}

function invalidRate(message: string): MoneyError {
  return new MoneyError("INVALID_RATE", message);
}

function isStorablePositive(value: bigint): boolean {
  return typeof value === "bigint" && value > 0n && value <= MAX_AMOUNT;
}

/** Validates and freezes a rate. The ratio is kept exactly as given, for the audit trail. */
export function fxRate(input: FxRate): FxRate {
  const { id, from, to, numerator, denominator } = input;
  if (typeof id !== "string" || id === "") throw invalidRate("A rate needs an id");
  if (!isCurrencyCode(from) || !isCurrencyCode(to)) {
    throw invalidRate(`Unknown currency in rate ${id}`);
  }
  if (from === to) throw invalidRate(`Rate ${id} converts ${from} to itself`);
  if (!isStorablePositive(numerator) || !isStorablePositive(denominator)) {
    throw invalidRate(`Rate ${id} must be a ratio of positive BIGINT whole numbers`);
  }
  return Object.freeze({ id, from, to, numerator, denominator });
}

const DECIMAL_RATE = /^([0-9]+)(?:\.([0-9]+))?$/;

/** Builds a rate from a decimal string such as `"1.27345"`, as an exact reduced ratio. */
export function rateFromDecimal(
  id: string,
  from: CurrencyCode,
  to: CurrencyCode,
  decimal: string,
): FxRate {
  const match = DECIMAL_RATE.exec(decimal);
  if (!match) throw invalidRate(`Not a positive decimal rate: ${JSON.stringify(decimal)}`);
  const [, whole = "", fraction = ""] = match;
  const numerator = BigInt(whole + fraction);
  const denominator = 10n ** BigInt(fraction.length);
  if (numerator === 0n) throw invalidRate(`Rate ${id} is zero`);
  const divisor = gcd(numerator, denominator);
  return fxRate({
    id,
    from,
    to,
    numerator: numerator / divisor,
    denominator: denominator / divisor,
  });
}

/**
 * The same snapshot read the other way round: GBP to USD as USD to GBP. It
 * keeps the id, and a ratio turned over is exact, so nothing is lost.
 */
export function inverseRate(rate: FxRate): FxRate {
  return fxRate({
    id: rate.id,
    from: rate.to,
    to: rate.from,
    numerator: rate.denominator,
    denominator: rate.numerator,
  });
}

/**
 * Converts at a rate snapshot. The exact result is a fraction of target minor
 * units; it is rounded once, here, half away from zero (so converting -x
 * gives exactly -(converting x)), and the rounding error is returned exactly.
 */
export function convert(m: Money, rate: FxRate): Conversion {
  assertSameCurrency(m, money(0n, rate.from));
  currency(rate.to);

  // amount (from-minor) / fromScale * (num / den) * toScale = N / D to-minor units
  const n = m.amount * rate.numerator * minorUnitScale(rate.to);
  const d = rate.denominator * minorUnitScale(rate.from);

  const rounded = divideRoundHalfAwayFromZero(n, d);
  return {
    converted: money(rounded, rate.to),
    rateId: rate.id,
    roundingError: reduce(rounded * d - n, d),
  };
}

/** n / d rounded to the nearest integer, halves away from zero. Requires d > 0. */
function divideRoundHalfAwayFromZero(n: bigint, d: bigint): bigint {
  const quotient = n / d; // truncates towards zero
  const remainder = n % d; // same sign as n
  const twiceRemainder = 2n * (remainder < 0n ? -remainder : remainder);
  if (twiceRemainder >= d) return n < 0n ? quotient - 1n : quotient + 1n;
  return quotient;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}

function reduce(numerator: bigint, denominator: bigint): Ratio {
  if (numerator === 0n) return { numerator: 0n, denominator: 1n };
  const divisor = gcd(numerator, denominator);
  return { numerator: numerator / divisor, denominator: denominator / divisor };
}
