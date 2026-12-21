import { z } from "zod";
import { defineEvent } from "../event.ts";
import { payoutCountry, uuidV7String } from "../wire.ts";

/** What a grievance is about (§9.2 KYB-7). The first three hold payouts when filed (D42). */
export const grievanceKind = z.enum([
  "not_received",
  "wrong_person",
  "money_taken",
  "staff_misconduct",
  "other",
]);
export const grievanceStatus = z.enum(["open", "taken", "resolved"]);

/**
 * A grievance was filed, taken or resolved. Never what was said, nor a phone
 * number. An allegation against staff names no beneficiary either: only
 * integrity officers may know who it concerns (D41).
 */
export const GrievanceChangedV1 = defineEvent({
  type: "grievance.changed",
  version: 1,
  topic: "grievance.events",
  payload: z
    .strictObject({
      grievance_id: uuidV7String,
      kind: grievanceKind,
      channel: z.enum(["ussd", "sms"]),
      country: payoutCountry,
      status: grievanceStatus,
      beneficiary_id: uuidV7String.nullable(),
      /** Whether it holds the beneficiary's payouts now. */
      holding: z.boolean(),
    })
    .refine((p) => p.kind !== "staff_misconduct" || p.beneficiary_id === null, {
      message: "an allegation against staff names no beneficiary in events",
    }),
});
