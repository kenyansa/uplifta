import { AuditRecordedV1, createEvent, findSensitiveKeys } from "@uplifta/contracts";
import type { Queryable } from "@uplifta/db";
import { eventTraceId, scrubText } from "@uplifta/logger";
import { enqueueAll, prepare, type OutboxRow } from "@uplifta/outbox";
import { canonicalJson, sha256Hex } from "./canonical.ts";

/** A record as plain data. Only its hash leaves the service. */
export type AuditedRecord = object | null;

export interface AuditEntry {
  /** The service recording this. */
  producer: string;
  /** Who did it: a user id or service name, never an email or a name. */
  actor: { type: "user" | "service" | "system"; id: string };
  /** What happened: `payout_batch.approved`. */
  action: string;
  /** What it happened to. */
  target: { type: string; id: string };
  /** The record before the change; null when it was created. */
  before: AuditedRecord;
  /** The record after the change; null when it was deleted. */
  after: AuditedRecord;
  /** Why, where a person had to say. PII in it is scrubbed. */
  reason?: string;
  /** The record's version, where it has one. */
  targetVersion?: number;
}

/**
 * Hashes a record. One that holds PII is refused: there are so few phone
 * numbers that its hash would give it away. Vault tokens are fine.
 */
function recordHash(record: AuditedRecord): string | null {
  if (record === null) return null;
  const sensitive = findSensitiveKeys(record);
  if (sensitive.length > 0) {
    throw new TypeError(
      `An audited record holds PII; pass vault tokens instead: ${sensitive.join(", ")}`,
    );
  }
  return sha256Hex(canonicalJson(record));
}

/** A change as it goes into the outbox, for `enqueueAll` with the events it belongs to. */
export function prepareAudit(entry: AuditEntry): OutboxRow {
  if (entry.actor.id.includes("@")) {
    throw new TypeError("An audit actor is an id, never an email address");
  }
  return prepare(
    AuditRecordedV1,
    createEvent(AuditRecordedV1, {
      producer: entry.producer,
      trace_id: eventTraceId(),
      aggregate_id: entry.target.id,
      aggregate_version: entry.targetVersion ?? 1,
      payload: {
        actor: entry.actor,
        action: entry.action,
        target: entry.target,
        before_hash: recordHash(entry.before),
        after_hash: recordHash(entry.after),
        reason: entry.reason === undefined ? null : scrubText(entry.reason),
      },
    }),
  );
}

/**
 * Adds a change to the audit trail (§5.6). Call it with the client of the
 * transaction that makes the change: both commit, or neither does. audit-svc
 * receives it through the outbox and adds it to the hash chain.
 */
export async function recordAudit(client: Queryable, entry: AuditEntry): Promise<void> {
  await enqueueAll(client, [prepareAudit(entry)]);
}
