// Building blocks for event payloads: how values travel on the wire.
import {
  CURRENCY_CODES,
  MoneyError,
  fromMinor,
  isCurrencyCode,
  toMinorString,
  type CurrencyCode,
  type Money,
} from "@uplifta/money";
import { z } from "zod";
import { UUID_V7_PATTERN } from "./uuid.ts";

const CANONICAL_MINOR = /^(?:0|-?[1-9][0-9]*)$/;

/**
 * Money on the wire (ADR-0003 §8), limited to the given currencies. Decodes
 * `{ amount_minor: "5000", currency: "GBP" }` into a Money value and encodes
 * it back. A JSON number is refused: it would pass through a float and lose
 * precision beyond 2^53. The currency list appears in the JSON Schema.
 */
export function moneyWireOf(currencies: readonly CurrencyCode[]) {
  const input = z.strictObject({
    amount_minor: z
      .string()
      .regex(CANONICAL_MINOR, "amount_minor must be a canonical integer string of minor units"),
    currency: z.enum(currencies as [CurrencyCode, ...CurrencyCode[]]),
  });
  return z.codec(input, moneyValue, {
    decode: (wire, ctx) => {
      try {
        return fromMinor(wire.amount_minor, wire.currency);
      } catch (error) {
        ctx.issues.push({
          code: "custom",
          message: error instanceof MoneyError ? error.message : String(error),
          input: wire,
        });
        return z.NEVER;
      }
    },
    encode: (m) => ({ amount_minor: toMinorString(m), currency: m.currency }),
  });
}

const moneyValue = z.custom<Money>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<Money>).amount === "bigint" &&
    isCurrencyCode(String((value as Partial<Money>).currency)),
  "expected a Money value",
);

/** Money in any supported currency. */
export const moneyWire = moneyWireOf(CURRENCY_CODES);

/**
 * A vault token standing in for PII (§5.5): `tok_phone_8f3a9c2b1d`. Payloads
 * carry tokens, never the values; the kind is checked so a national-ID token
 * cannot be passed where a phone token is expected.
 */
export function token(kind: string) {
  return z
    .string()
    .regex(new RegExp(`^tok_${kind}_[A-Za-z0-9]{8,64}$`), `expected a ${kind} vault token`);
}

// A pattern rather than a refine, so it survives into the JSON Schema.
export const uuidV7String = z.string().regex(UUID_V7_PATTERN, "expected a lower-case UUIDv7");

export const traceId = z
  .string()
  .regex(/^[0-9a-f]{32}$/, "expected a 32-digit lower-case hex trace id")
  .refine((id) => !/^0+$/.test(id), "trace id must not be all zeros");

export const serviceName = z.string().regex(/^[a-z][a-z0-9-]{1,62}$/, "expected a service name");

/** Ledger account codes (§7 LED-2): `gateway_receivable:GBP`, `rail_float:mpesa-ke:KES`. */
export const accountCode = z
  .string()
  .regex(/^[a-z][a-z_]*(?::[A-Za-z0-9][A-Za-z0-9_-]*)*$/, "expected a ledger account code");

/** The five payout countries (D5). */
export const payoutCountry = z.enum(["KE", "UG", "TZ", "MW", "BW"]);
export type PayoutCountry = z.output<typeof payoutCountry>;

/** What beneficiaries in each country are paid in. */
export const PAYOUT_CURRENCY = {
  KE: "KES",
  UG: "UGX",
  TZ: "TZS",
  MW: "MWK",
  BW: "BWP",
} as const satisfies Record<PayoutCountry, CurrencyCode>;

/** The rails of §8.4: where each pays, and to a phone number or a bank account. */
export const RAILS = {
  "mpesa-ke": { country: "KE", pays: "phone" },
  "airtel-ke": { country: "KE", pays: "phone" },
  "bank-ke": { country: "KE", pays: "account" },
  "mtn-ug": { country: "UG", pays: "phone" },
  "airtel-ug": { country: "UG", pays: "phone" },
  "mpesa-tz": { country: "TZ", pays: "phone" },
  "airtel-tz": { country: "TZ", pays: "phone" },
  "airtel-mw": { country: "MW", pays: "phone" },
  "mpamba-mw": { country: "MW", pays: "phone" },
  "orange-bw": { country: "BW", pays: "phone" },
  "bank-bw": { country: "BW", pays: "account" },
} as const satisfies Record<string, { country: PayoutCountry; pays: "phone" | "account" }>;
export type Rail = keyof typeof RAILS;

export const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, "expected a SHA-256 hex digest");

/** A UTC timestamp with a Z suffix. */
export const utcTimestamp = z.iso.datetime();
