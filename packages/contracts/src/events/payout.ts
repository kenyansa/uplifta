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

/**
 * The saga of one payment (§8.2). `held` and `cancelled` never had money.
 * `manual_review` waits for a person.
 */
export const payoutTransferStatus = z.enum([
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
]);

/** One beneficiary's payment has moved on. `aggregate_version` gives the order. */
export const PayoutTransferChangedV1 = defineEvent({
  type: "payout.transfer_changed",
  version: 1,
  topic: "payout.transfer.events",
  payload: z.strictObject({
    transfer_id: uuidV7String,
    batch_id: uuidV7String,
    programme_id: uuidV7String,
    cycle_id: uuidV7String,
    beneficiary_id: uuidV7String,
    country: payoutCountry,
    rail: z.enum(Object.keys(RAILS) as [Rail, ...Rail[]]),
    amount: moneyWire.refine(isPositive, "must be more than zero"),
    status: payoutTransferStatus,
    /** Why it failed, or why a person must look at it. */
    reason: z
      .string()
      .regex(/^[a-z][a-z_]*$/)
      .nullable(),
  }),
});
