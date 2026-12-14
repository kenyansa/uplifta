import { z } from "zod";
import { defineEvent } from "../event.ts";
import { sha256Hex } from "../wire.ts";

/**
 * A state change to be written to the hash-chained audit log (§5.6).
 * audit-svc computes the chain hash; producers send who, what, which record
 * and the before/after hashes of that record, never the record itself.
 */
export const AuditRecordedV1 = defineEvent({
  type: "audit.recorded",
  version: 1,
  topic: "audit.events",
  payload: z.strictObject({
    actor: z.strictObject({
      type: z.enum(["user", "service", "system"]),
      /** A principal id (user id or service name), never an email or name. */
      id: z.string().min(1).max(200),
    }),
    /** What happened, e.g. `payout_batch.approved` or `vault.detokenised`. */
    action: z
      .string()
      .regex(/^[a-z][a-z_]*(?:\.[a-z][a-z_]*)+$/, "expected an action like payout_batch.approved"),
    target: z.strictObject({
      type: z.string().regex(/^[a-z][a-z_]*$/),
      id: z.string().min(1).max(200),
    }),
    /** SHA-256 of the record's canonical JSON before the change; null when created. */
    before_hash: sha256Hex.nullable(),
    /** SHA-256 after the change; null when deleted (only for non-ledger records). */
    after_hash: sha256Hex.nullable(),
    /** Required by policy for sensitive actions such as revealing PII (§11.4). */
    reason: z.string().min(1).max(500).nullable(),
  }),
});
