import { DONOR_CURRENCIES, isNegative, isPositive } from "@uplifta/money";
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
  /** The gateway's own id (PayPal capture, M-Pesa MerchantRequestID), for dedup and recon. */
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

/** Replaced by version 3, which adds the fee, before anything sent it. */
export const DonationSucceededV2 = defineEvent({
  type: "donation.succeeded",
  version: 2,
  topic: "donation.events",
  payload: z.strictObject({ ...gift, gateway: z.enum(["paypal", "daraja"]) }),
});

const gateway = z.enum(["paypal", "daraja"]);
const notNegative = moneyWireOf(DONOR_CURRENCIES).refine(
  (amount) => !isNegative(amount),
  "must not be below zero",
);

/**
 * A gift has been paid, as the gateway says, never the browser (§6.2). The
 * ledger books it from this event. Donor details stay in donation-svc; the
 * event carries only the donor id.
 */
export const DonationSucceededV3 = defineEvent({
  type: "donation.succeeded",
  version: 3,
  topic: "donation.events",
  payload: z.strictObject({
    ...gift,
    gateway,
    /** What the gateway keeps of `amount`, in the same currency. */
    fee: notNegative,
  }),
});

const reversal = {
  donation_id: gift.donation_id,
  donor_id: gift.donor_id,
  gateway,
  gateway_reference: gift.gateway_reference,
};

/** Money went back to the donor: all of the gift, or part of it. */
export const DonationRefundedV1 = defineEvent({
  type: "donation.refunded",
  version: 1,
  topic: "donation.events",
  payload: z.strictObject({
    ...reversal,
    refund_id: uuidV7String,
    amount: gift.amount,
    /** What the gateway gave back of its fee; PayPal gives nothing back. */
    fee_returned: notNegative,
  }),
});

/**
 * The gateway will not give this refund, so the money the ledger held for it
 * (ADR-0007) is free again.
 */
export const DonationRefundFailedV1 = defineEvent({
  type: "donation.refund_failed",
  version: 1,
  topic: "donation.events",
  payload: z.strictObject({
    donation_id: gift.donation_id,
    donor_id: gift.donor_id,
    gateway,
    refund_id: uuidV7String,
    amount: gift.amount,
  }),
});

/** The donor's bank or PayPal questions a gift. Until it is settled, `amount` is not ours to spend. */
export const DonationDisputedV1 = defineEvent({
  type: "donation.disputed",
  version: 1,
  topic: "donation.events",
  payload: z.strictObject({
    ...reversal,
    dispute_id: uuidV7String,
    amount: gift.amount,
  }),
});

/** A dispute is settled. `reinstated` is ours again: zero when the donor won. */
export const DonationDisputeClosedV1 = defineEvent({
  type: "donation.dispute_closed",
  version: 1,
  topic: "donation.events",
  payload: z.strictObject({
    ...reversal,
    dispute_id: uuidV7String,
    outcome: z.enum(["won", "lost"]),
    reinstated: notNegative,
  }),
});

/**
 * A payment was tried, and the bank, the donor or M-Pesa said no. No money
 * moved. The gift may still be paid with another card. risk-svc counts these:
 * many small ones are how stolen cards are tested (§6.3).
 */
export const DonationPaymentDeclinedV1 = defineEvent({
  type: "donation.payment_declined",
  version: 1,
  topic: "donation.events",
  payload: z.strictObject({
    donation_id: gift.donation_id,
    donor_id: gift.donor_id,
    gateway,
    amount: gift.amount,
    /** The check this try had passed; null for a monthly charge of a saved card. */
    screening_id: uuidV7String.nullable(),
    failure_code: z.string().min(1).max(80),
  }),
});
