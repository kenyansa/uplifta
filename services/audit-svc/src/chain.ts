// The hash chain (spec §5.6): hash = SHA-256(prev_hash || canonical_json(row)).
import { canonicalJson, sha256Hex } from "@uplifta/audit-client";
import type { AuditRecordedV1, EventOf } from "@uplifta/contracts";
import type { Queryable } from "@uplifta/db";

/** What the first row has in place of a hash before it. */
export const GENESIS = "0".repeat(64);

/** Only one transaction at a time may add to the chain. */
const CHAIN_LOCK = 0x0a0d17;

/**
 * Every column but the hash, as text: what is stored is exactly what is
 * hashed, times to the microsecond included.
 */
export interface ChainRow {
  seq: string;
  event_id: string;
  occurred_at: string;
  recorded_at: string;
  producer: string;
  trace_id: string;
  aggregate_id: string;
  aggregate_version: string;
  actor_type: string;
  actor_id: string;
  action: string;
  target_type: string;
  target_id: string;
  before_hash: string | null;
  after_hash: string | null;
  reason: string | null;
  prev_hash: string;
}

export const rowHash = (row: ChainRow): string => sha256Hex(row.prev_hash + canonicalJson(row));

const time = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${column}`;

/** Reads rows back in the form they were hashed in. */
export const CHAIN_COLUMNS = `
  seq::text, event_id::text, ${time("occurred_at")}, ${time("recorded_at")}, producer, trace_id,
  aggregate_id, aggregate_version::text, actor_type, actor_id, action, target_type, target_id,
  before_hash, after_hash, reason, prev_hash`;

const microseconds = (at: Date) => at.toISOString().replace("Z", "000Z");

/**
 * Postgres cannot store a NUL or half a surrogate pair. Replaced before
 * hashing, or such a text would block the chain or look tampered with.
 */
const storable = (text: string) => text.toWellFormed().replaceAll("\0", "�");

/**
 * Adds an event to the end of the chain, in the caller's transaction. An
 * event already in the chain is left alone; returns false for it.
 */
export async function appendToChain(
  db: Queryable,
  event: EventOf<typeof AuditRecordedV1>,
  now = new Date(),
): Promise<boolean> {
  // Held until commit. Whoever waited here then reads the new last row.
  await db.query("SELECT pg_advisory_xact_lock($1)", [CHAIN_LOCK]);
  const known = await db.query("SELECT FROM audit_events WHERE event_id = $1", [event.event_id]);
  if (known.rowCount !== 0) return false;
  const { rows } = await db.query<{ seq: bigint; hash: string }>(
    "SELECT seq, hash FROM audit_events ORDER BY seq DESC LIMIT 1",
  );
  const last = rows[0] ?? { seq: 0n, hash: GENESIS };

  const { actor, action, target, before_hash, after_hash, reason } = event.payload;
  const row: ChainRow = {
    seq: (last.seq + 1n).toString(),
    event_id: event.event_id,
    occurred_at: microseconds(new Date(event.occurred_at)),
    recorded_at: microseconds(now),
    producer: event.producer,
    trace_id: event.trace_id,
    aggregate_id: storable(event.aggregate_id),
    aggregate_version: String(event.aggregate_version),
    actor_type: actor.type,
    actor_id: storable(actor.id),
    action,
    target_type: target.type,
    target_id: storable(target.id),
    before_hash,
    after_hash,
    reason: reason === null ? null : storable(reason),
    prev_hash: last.hash,
  };
  const columns = Object.keys(row);
  await db.query(
    `INSERT INTO audit_events (${columns.join(", ")}, hash)
     VALUES (${columns.map((_, i) => `$${String(i + 1)}`).join(", ")}, $${String(columns.length + 1)})`,
    [...Object.values<string | null>({ ...row }), rowHash(row)],
  );
  return true;
}
