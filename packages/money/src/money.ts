import { currency, minorUnitScale, type CurrencyCode } from "./currency.ts";
import { MoneyError } from "./errors.ts";

/**
 * An amount of one currency, in integer minor units (pence, cents; yen and
 * shillings for zero-decimal currencies). Immutable. See ADR-0003.
 */
export interface Money {
  readonly amount: bigint;
  readonly currency: CurrencyCode;
}

/**
 * Largest amount, in minor units: the top of Postgres BIGINT, 2^63 - 1. The
 * range is symmetric (the most negative amount is -MAX_AMOUNT), so negating a
 * valid amount always gives a valid amount.
 */
export const MAX_AMOUNT = 2n ** 63n - 1n;

/** Creates a Money value. The only constructor: every other function goes through it. */
export function money(amount: bigint, code: CurrencyCode): Money {
  currency(code);
  if (typeof amount !== "bigint") {
    throw new MoneyError("INVALID_AMOUNT", `Amount must be a bigint of minor units`);
  }
  if (amount > MAX_AMOUNT || amount < -MAX_AMOUNT) {
    throw new MoneyError("OUT_OF_RANGE", `Amount is outside the storable range`);
  }
  return Object.freeze({ amount, currency: code });
}

const CANONICAL_MINOR = /^(?:0|-?[1-9][0-9]*)$/;

/**
 * Reads the wire format: a canonical integer string of minor units
 * (`"5000"`, `"-5"`, `"0"`). Leading zeros, `-0`, signs, spaces and decimals
 * are refused, so each amount has exactly one string form.
 */
export function fromMinor(minor: string, code: CurrencyCode): Money {
  if (!CANONICAL_MINOR.test(minor)) {
    throw new MoneyError(
      "INVALID_AMOUNT",
      `Not a canonical minor-unit amount: ${JSON.stringify(minor)}`,
    );
  }
  return money(BigInt(minor), code);
}

/** Writes the wire format: the amount in minor units as a canonical integer string. */
export function toMinorString(m: Money): string {
  return m.amount.toString();
}

const DECIMAL = /^(-?)([0-9]+)(?:\.([0-9]+))?$/;

/**
 * Parses a decimal amount in major units (`"50.00"`, `"50"`, `"-12.34"`).
 * Refuses anything with more decimals than the currency allows (`"1000.5"`
 * JPY, even `"1000.0"`): money is never rounded on input. Thousands
 * separators, exponents, `+`, spaces and non-ASCII digits are refused too.
 */
export function parse(decimal: string, code: CurrencyCode): Money {
  const match = DECIMAL.exec(decimal);
  if (!match) {
    throw new MoneyError("INVALID_AMOUNT", `Not a decimal amount: ${JSON.stringify(decimal)}`);
  }
  const [, sign = "", whole = "", fraction = ""] = match;
  const digits = currency(code).minorUnits;
  if (fraction.length > digits) {
    throw new MoneyError(
      "TOO_MANY_DECIMALS",
      `${code} allows ${String(digits)} decimal places; got ${JSON.stringify(decimal)}`,
    );
  }
  const minor = BigInt(whole + fraction.padEnd(digits, "0"));
  return money(sign === "-" ? -minor : minor, code);
}

/** The exact decimal in major units, with exactly the currency's decimals: `"50.00"`, `"1000"`. */
export function toDecimalString(m: Money): string {
  const digits = currency(m.currency).minorUnits;
  const negative = m.amount < 0n;
  const absolute = negative ? -m.amount : m.amount;
  const scale = minorUnitScale(m.currency);
  const whole = (absolute / scale).toString();
  const fraction = digits === 0 ? "" : `.${(absolute % scale).toString().padStart(digits, "0")}`;
  return `${negative ? "-" : ""}${whole}${fraction}`;
}

const formatters = new Map<string, Intl.NumberFormat>();

/**
 * Formats for display, always with the currency code (§11.3): `"GBP 50.00"`,
 * `"UGX 1,000,000"`. Decimals come from our registry, not from ICU. The exact
 * decimal string is handed to Intl, so no float is involved at any size.
 */
export function format(m: Money, locale = "en"): string {
  const digits = currency(m.currency).minorUnits;
  const key = `${locale}|${m.currency}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, {
      style: "currency",
      currency: m.currency,
      currencyDisplay: "code",
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    formatters.set(key, formatter);
  }
  return formatter.format(toDecimalString(m) as Intl.StringNumericLiteral);
}
