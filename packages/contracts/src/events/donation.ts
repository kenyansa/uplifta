import { DONOR_CURRENCIES, isPositive } from "@uplifta/money";
import { z } from "zod";
import { defineEvent } from "../event.ts";
import { moneyWireOf, payoutCountry, uuidV7String } from "../wire.ts";

/** Where a gift may be spent (ING-4). */
export const giftRestriction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("unrestricted") }),
  z.strictObject({ kind: z.literal("country"), country: payoutCountry }),
  z.strictObject({ kind: z.literal("programme"), programme_id: uuidV7String }),
]);

const gift = {
  donation_id: uuidV7String,
  donor_id: uuidV7String,
  amount: moneyWireOf(DONOR_CURRENCIES).refine(isPositive, "a gift must be more than zero"),
  /** The gateway's own id (PayPal capture, M-Pesa receipt), for dedup and recon. */
  gateway_reference: z.string().min(1).max(255),
  method: z.enum(["card", "wallet", "mpesa", "sepa_debit", "bacs_debit"]),
  schedule: z.enum(["one_off", "monthly"]),
  restriction: giftRestriction,
  receipt_number: z
    .string()
    .regex(/^UPL-\d{4}-\d{6,}$/, "expected a receipt number like UPL-2026-000123"),
};

/** Replaced by version 2 before anything sent it; kept because it was published. */
export const DonationSucceededV1 = defineEvent({
  type: "donation.succeeded",
  version: 1,
  topic: "donation.events",
  payload: z.strictObject({
    donation_id: gift.donation_id,
    donor_id: gift.donor_id,
    amount: gift.amount,
    gateway: z.enum(["stripe", "daraja"]),
    gateway_reference: gift.gateway_reference,
    method: gift.method,
    schedule: gift.schedule,
    restriction: gift.restriction,
    receipt_number: gift.receipt_number,
  }),
});

/**
 * A gift has been paid, as decided by the gateway webhook, never the browser
 * redirect (§6.2). The ledger books it from this event. Donor details stay in
 * donation-svc; the event carries only the donor id.
 */
export const DonationSucceededV2 = defineEvent({
  type: "donation.succeeded",
  version: 2,
  topic: "donation.events",
  payload: z.strictObject({ ...gift, gateway: z.enum(["paypal", "daraja"]) }),
});
