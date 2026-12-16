import { z } from "zod";
import { defineEvent } from "../event.ts";
import { uuidV7String } from "../wire.ts";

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
