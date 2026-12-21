import { isPositive } from "@uplifta/money";
import { z } from "zod";
import { defineEvent } from "../event.ts";
import { RAILS, moneyWire, moneyWireOf, payoutCountry, uuidV7String, type Rail } from "../wire.ts";

/** The lifecycle of §8.1 (EGR-2), and `cancelled` for a batch given up before it was funded. */
export const payoutBatchStatus = z.enum([
  "draft",
  "risk_screened",
  "approved",
  "funded",
  "dispatching",
  "completed",
  "partially_failed",
  "cancelled",
]);

/** A payout batch was made, or has moved on. `aggregate_version` gives the order. */
export const PayoutBatchChangedV1 = defineEvent({
  type: "payout.batch_changed",
  version: 1,
  topic: "payout.batch.events",
  payload: z.strictObject({
    batch_id: uuidV7String,
    programme_id: uuidV7String,
    cycle_id: uuidV7String,
    country: payoutCountry,
    status: payoutBatchStatus,
    /** These are null until the batch is screened. */
    payable: z.number().int().min(0).nullable(),
    held: z.number().int().min(0).nullable(),
    total: moneyWire.refine(isPositive, "must be more than zero").nullable(),
    /** What it takes from the programme's fund. */
    fund_total: moneyWireOf(["USD"]).refine(isPositive, "must be more than zero").nullable(),
  }),
});

const statusesV1 = [
  "pending",
  "held",
  "cancelled",
  "funds_reserved",
  "risk_cleared",
  "submitted",
  "accepted_by_rail",
  "unknown",
  "confirmed",
  "failed",
  "manual_review",
] as const;

/**
 * The saga of one payment (§8.2). `held` and `cancelled` never had money.
 * `manual_review` waits for a person. It ends as `booked`, or, if it was given
 * up, as `reserve_released`: its money is back in the programme's fund.
 */
export const payoutTransferStatus = z.enum([...statusesV1, "booked", "reserve_released"]);

const transferPayload = <S extends z.ZodType>(status: S) =>
  z.strictObject({
    transfer_id: uuidV7String,
    batch_id: uuidV7String,
    programme_id: uuidV7String,
    cycle_id: uuidV7String,
    beneficiary_id: uuidV7String,
    country: payoutCountry,
    rail: z.enum(Object.keys(RAILS) as [Rail, ...Rail[]]),
    amount: moneyWire.refine(isPositive, "must be more than zero"),
    status,
    /** Why it failed, or why a person must look at it. */
    reason: z
      .string()
      .regex(/^[a-z][a-z_]*$/)
      .nullable(),
  });

/** Before payments were booked. Nothing sends it any more. */
export const PayoutTransferChangedV1 = defineEvent({
  type: "payout.transfer_changed",
  version: 1,
  topic: "payout.transfer.events",
  payload: transferPayload(z.enum(statusesV1)),
});

/** One beneficiary's payment has moved on. `aggregate_version` gives the order. */
export const PayoutTransferChangedV2 = defineEvent({
  type: "payout.transfer_changed",
  version: 2,
  topic: "payout.transfer.events",
  payload: transferPayload(payoutTransferStatus),
});

const attemptStatus = z.enum([
  "queued",
  "submitted",
  "accepted_by_rail",
  "unknown",
  "confirmed",
  "failed",
]);
/** One try at paying, as the rail knows it: by our reference, and by its own id once it said. */
const attempt = z.strictObject({
  attempt_id: uuidV7String,
  number: z.number().int().min(1),
  /** Ours, sent with the payment and on the rail's statement. */
  reference: z.uuid(),
  status: attemptStatus,
  rail_id: z.string().min(1).max(100).nullable(),
});

/**
 * As version 2, with the payment's attempts as they stand, so that a rail's
 * statement can be matched to them: a line may name one that failed, or two
 * of one payment (§8.5, ADR-0012).
 */
export const PayoutTransferChangedV3 = defineEvent({
  type: "payout.transfer_changed",
  version: 3,
  topic: "payout.transfer.events",
  payload: transferPayload(payoutTransferStatus).extend({
    attempts: z
      .array(attempt)
      .max(20)
      .refine(
        (all) => new Set(all.map(({ number }) => number)).size === all.length,
        "an attempt number twice",
      )
      .refine(
        (all) => new Set(all.map(({ reference }) => reference)).size === all.length,
        "a reference twice",
      ),
  }),
});
