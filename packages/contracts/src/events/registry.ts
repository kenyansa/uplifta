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

/** Somebody was enrolled, as far as fraud signals need it (§9.4). */
export const BeneficiaryEnrolledV1 = defineEvent({
  type: "registry.beneficiary_enrolled",
  version: 1,
  topic: "registry.beneficiary.events",
  payload: z.strictObject({
    beneficiary_id: uuidV7String,
    programme_id: uuidV7String,
    country: payoutCountry,
    /** The user id of whoever enrolled them. */
    officer_id: z.string().min(1).max(200),
    enrolled_at: z.iso.datetime(),
    outside_area: z.boolean(),
    /** Others whom the same officer enrolled at exactly this point. Not where that is. */
    same_point: z.array(uuidV7String).max(500),
  }),
});

/**
 * Somebody was enrolled. Since V2 also when it was, by the phone's clock
 * (§9.3): it may have come days later.
 */
export const BeneficiaryEnrolledV2 = defineEvent({
  type: "registry.beneficiary_enrolled",
  version: 2,
  topic: "registry.beneficiary.events",
  payload: z.strictObject({
    beneficiary_id: uuidV7String,
    programme_id: uuidV7String,
    country: payoutCountry,
    /** The user id of whoever enrolled them. */
    officer_id: z.string().min(1).max(200),
    /** When it reached us. */
    enrolled_at: z.iso.datetime(),
    /**
     * When it was done, by the phone's clock, set right by how far that clock
     * was off when it sent it. Null: not from a phone.
     */
    recorded_at: z.iso.datetime().nullable(),
    outside_area: z.boolean(),
    /** Others whom the same officer enrolled at exactly this point. Not where that is. */
    same_point: z.array(uuidV7String).max(500),
  }),
});

/** A photo of somebody arrived, and whom else the same photo is of (§9.4). Not the photo. */
export const PhotoCheckedV1 = defineEvent({
  type: "registry.photo_checked",
  version: 1,
  topic: "registry.beneficiary.events",
  payload: z.strictObject({
    beneficiary_id: uuidV7String,
    programme_id: uuidV7String,
    country: payoutCountry,
    /** Whoever took it. */
    officer_id: z.string().min(1).max(200),
    checked_at: z.iso.datetime(),
    /** Others with the same photo, of any programme in the country. */
    same_photo: z.array(uuidV7String).max(500),
  }),
});

/** Somebody has a payout number, and what was noticed about it (§9.4). Not the number. */
export const PayoutNumberRegisteredV1 = defineEvent({
  type: "registry.payout_number_registered",
  version: 1,
  topic: "registry.beneficiary.events",
  payload: z.strictObject({
    instrument_id: uuidV7String,
    beneficiary_id: uuidV7String,
    programme_id: uuidV7String,
    country: payoutCountry,
    agent_id: z.string().min(1).max(50),
    registered_at: z.iso.datetime(),
    /** How alike the rail's name is, from 0 to 100. Null: the rail does not tell. */
    name_score: z.number().int().min(0).max(100).nullable(),
    /** When the carrier last gave it another SIM card. Null: not that we know. */
    sim_swapped_at: z.iso.datetime().nullable(),
    /** Others who are or were paid on it. */
    shared_with: z.array(uuidV7String).max(500),
  }),
});
