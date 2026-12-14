import { MoneyError } from "./errors.ts";

/**
 * Supported currencies and their ISO 4217 minor-unit digits (CLAUDE.md §5.1).
 * `donor`: accepted for gifts. `payout`: paid to beneficiaries.
 */
const REGISTRY = {
  USD: { minorUnits: 2, donor: true, payout: false },
  GBP: { minorUnits: 2, donor: true, payout: false },
  EUR: { minorUnits: 2, donor: true, payout: false },
  JPY: { minorUnits: 0, donor: true, payout: false },
  CAD: { minorUnits: 2, donor: true, payout: false },
  AUD: { minorUnits: 2, donor: true, payout: false },
  CHF: { minorUnits: 2, donor: true, payout: false },
  KES: { minorUnits: 2, donor: true, payout: true },
  UGX: { minorUnits: 0, donor: false, payout: true },
  TZS: { minorUnits: 2, donor: false, payout: true },
  MWK: { minorUnits: 2, donor: false, payout: true },
  BWP: { minorUnits: 2, donor: false, payout: true },
} as const satisfies Record<string, { minorUnits: number; donor: boolean; payout: boolean }>;

export type CurrencyCode = keyof typeof REGISTRY;

export interface Currency {
  readonly code: CurrencyCode;
  /** Digits after the decimal point: 2 for GBP (pence), 0 for JPY and UGX. */
  readonly minorUnits: number;
  readonly donor: boolean;
  readonly payout: boolean;
}

export const CURRENCY_CODES: readonly CurrencyCode[] = Object.freeze(
  Object.keys(REGISTRY) as CurrencyCode[],
);

export const DONOR_CURRENCIES: readonly CurrencyCode[] = Object.freeze(
  CURRENCY_CODES.filter((code) => REGISTRY[code].donor),
);

export const PAYOUT_CURRENCIES: readonly CurrencyCode[] = Object.freeze(
  CURRENCY_CODES.filter((code) => REGISTRY[code].payout),
);

export function isCurrencyCode(value: string): value is CurrencyCode {
  return Object.hasOwn(REGISTRY, value);
}

/** Looks up a currency. Throws UNKNOWN_CURRENCY for anything not in the registry. */
export function currency(code: string): Currency {
  if (!isCurrencyCode(code)) {
    throw new MoneyError("UNKNOWN_CURRENCY", `Unknown currency: ${code}`);
  }
  return { code, ...REGISTRY[code] };
}

/** 10 ** minorUnits, as a bigint: the number of minor units in one major unit. */
export function minorUnitScale(code: CurrencyCode): bigint {
  return 10n ** BigInt(REGISTRY[code].minorUnits);
}
