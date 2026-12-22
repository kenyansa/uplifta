import { z } from "zod";
import { defineEvent } from "../event.ts";
import { payoutCountry, uuidV7String } from "../wire.ts";

/** What risk-svc said about a gift, and which rules made it say so (§6.3). */
export const RiskDecisionMadeV1 = defineEvent({
  type: "risk.decision_made",
  version: 1,
  topic: "risk.decisions",
  payload: z.strictObject({
    screening_id: uuidV7String,
    donation_id: uuidV7String,
    /** gift: before anything is asked of the donor. payment: before the money is taken. */
    stage: z.enum(["gift", "payment"]),
    /** verify: only with the bank's own check of the card's owner (3-D Secure). */
    outcome: z.enum(["allow", "verify", "block"]),
    rules: z.array(z.string().regex(/^[a-z_]{1,40}$/)).max(20),
    /** Asked after the fact, because risk-svc had not answered in time (§5.7). */
    late: z.boolean(),
  }),
});

export const fraudCaseStatus = z.enum(["open", "investigating", "confirmed", "closed"]);

/**
 * A fraud case was opened, taken on, confirmed, cleared or closed (§9.4, D45),
 * for Insights' open cases and fraud-loss rate. It names the people found to
 * be fraud, by id, and nothing else about them; an officer's case does not
 * name the officer.
 */
export const RiskCaseChangedV1 = defineEvent({
  type: "risk.case_changed",
  version: 1,
  topic: "risk.decisions",
  payload: z
    .strictObject({
      case_id: uuidV7String,
      programme_id: uuidV7String,
      country: payoutCountry,
      subject_type: z.enum(["officer", "beneficiary"]),
      status: fraudCaseStatus,
      /** Whether it was fraud; null until somebody has found out. */
      fraud: z.boolean().nullable(),
      /** Who was found to be fraud: what they were paid counts as lost. */
      fraud_beneficiary_ids: z.array(uuidV7String).max(1000),
    })
    .refine((p) => (p.status === "open" || p.status === "investigating") === (p.fraud === null), {
      error: "only a case still being looked into has no finding",
    })
    .refine((p) => p.fraud === true || p.fraud_beneficiary_ids.length === 0, {
      error: "only a case found to be fraud names people",
    }),
});
