import {
  AuditRecordedV1,
  createEvent,
  createRegistry,
  encodeEvent,
  type EventOf,
} from "@uplifta/contracts";
import { createPool, migrate, type Pool, type Queryable } from "@uplifta/db";
import { outboxMigrations } from "@uplifta/outbox";
import { createTestDatabase } from "@uplifta/test-utils";
import { inboxMigrations, type IncomingMessage } from "../src/index.ts";

export type TestEvent = EventOf<typeof AuditRecordedV1>;

/** What the test consumers consume: a consumer's registry holds only its own events. */
export const auditEvents = createRegistry([AuditRecordedV1]);

export function makeEvent(aggregateId: string, aggregateVersion = 1): TestEvent {
  return createEvent(AuditRecordedV1, {
    producer: "inbox-test",
    trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
    aggregate_id: aggregateId,
    aggregate_version: aggregateVersion,
    payload: {
      actor: { type: "service", id: "inbox-test" },
      action: "widget.changed",
      target: { type: "widget", id: aggregateId },
      before_hash: null,
      after_hash: "a".repeat(64),
      reason: null,
    },
  });
}

/** The message as a Kafka consumer would hand it over. */
export function asMessage(event: TestEvent, offset = 0n): IncomingMessage {
  return {
    topic: AuditRecordedV1.topic,
    partition: 0,
    offset,
    value: JSON.stringify(encodeEvent(AuditRecordedV1, event)),
    headers: {},
  };
}

/**
 * A database for a consumer: inbox, outbox (to produce test events) and an
 * `effects` table. The handler's effect is a plain increment, which is not
 * idempotent on its own: any double processing shows up as a count above 1.
 */
export async function consumerDatabase(adminUrl: string): Promise<{ url: string; pool: Pool }> {
  const url = await createTestDatabase(adminUrl, "inbox");
  await migrate({ url, sets: [inboxMigrations, outboxMigrations] });
  const pool = createPool({ url, applicationName: "inbox-test" });
  await pool.query(
    "CREATE TABLE effects (aggregate_id text PRIMARY KEY, n integer NOT NULL, last_version integer)",
  );
  return { url, pool };
}

export async function applyEffect(db: Queryable, event: TestEvent): Promise<void> {
  await db.query(
    `INSERT INTO effects (aggregate_id, n, last_version) VALUES ($1, 1, $2)
     ON CONFLICT (aggregate_id) DO UPDATE SET n = effects.n + 1, last_version = $2`,
    [event.aggregate_id, event.aggregate_version],
  );
}

export async function effectCount(db: Queryable, aggregateId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>("SELECT n FROM effects WHERE aggregate_id = $1", [
    aggregateId,
  ]);
  return rows[0]?.n ?? 0;
}
