import { isPositive } from "@uplifta/money";
import { z } from "zod";
import { defineEvent } from "../event.ts";
import { moneyWire, moneyWireOf, payoutCountry, uuidV7String } from "../wire.ts";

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
