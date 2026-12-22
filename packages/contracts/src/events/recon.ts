import { z } from "zod";
import { defineEvent } from "../event.ts";
import {
  moneyWireOf,
  PAYOUT_CURRENCY,
  RAILS,
  utcTimestamp,
  uuidV7String,
  type Rail,
} from "../wire.ts";

const rail = z.enum(Object.keys(RAILS) as [Rail, ...Rail[]]);
const day = z.iso.date();
const inRailCurrency = moneyWireOf(Object.values(PAYOUT_CURRENCY));

export const reconCaseKind = z.enum([
  "missing_on_rail",
  "missing_in_ledger",
  "amount_mismatch",
  "duplicate_on_rail",
  "status_mismatch",
]);
export const reconCaseStatus = z.enum(["open", "taken", "resolved"]);

/**
 * A reconciliation case was opened, taken or resolved (§8.5, D38, D45), for
 * Insights' open exceptions. Who took it, why, and our reference stay in
 * recon-svc.
 */
export const ReconCaseChangedV1 = defineEvent({
  type: "recon.case_changed",
  version: 1,
  topic: "recon.exceptions",
  payload: z
    .strictObject({
      case_id: uuidV7String,
      kind: reconCaseKind,
      rail,
      day,
      /** What may be wrong, in the rail's currency. */
      amount: inRailCurrency,
      status: reconCaseStatus,
      due_at: utcTimestamp,
      resolution: z.enum(["explained", "adjusted"]).nullable(),
    })
    .refine((p) => (p.status === "resolved") === (p.resolution !== null), {
      error: "a case is resolved one way or another, and only then",
    }),
});

/**
 * A day of a rail was matched (§8.5, D45): how many items there were and how
 * many matched. Matched again, the later run replaces the earlier.
 */
export const ReconRunCompletedV1 = defineEvent({
  type: "recon.run_completed",
  version: 1,
  topic: "recon.exceptions",
  payload: z
    .strictObject({
      rail,
      day,
      /** Statement lines, and our payments of the day that no line has. */
      items: z.number().int().min(0),
      matched: z.number().int().min(0),
      exceptions: z.number().int().min(0),
      matched_at: utcTimestamp,
    })
    .refine((p) => p.matched <= p.items, { error: "no more can match than there are" }),
});
