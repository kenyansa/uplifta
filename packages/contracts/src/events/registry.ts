import { z } from "zod";
import { defineEvent } from "../event.ts";
import { payoutCountry, uuidV7String } from "../wire.ts";

/** The lifecycle of §9.1. */
export const beneficiaryStatus = z.enum([
  "censused",
  "enrolled",
  "verified",
  "eligible",
  "approved",
  "active",
  "graduated",
  "rejected",
  "on_hold",
  "flagged",
  "withdrawn",
]);

/** Somebody was counted or enrolled, or has moved on. `aggregate_version` gives the order. */
export const BeneficiaryChangedV1 = defineEvent({
  type: "registry.beneficiary_changed",
  version: 1,
  topic: "registry.beneficiary.events",
  payload: z.strictObject({
    beneficiary_id: uuidV7String,
    programme_id: uuidV7String,
    country: payoutCountry,
    status: beneficiaryStatus,
    /** Null: they are new. */
    previous_status: beneficiaryStatus.nullable(),
    /** What a person still has to look at, such as `not_in_census`. */
    review_reasons: z.array(z.string().regex(/^[a-z_]{3,40}$/)).max(50),
  }),
});
