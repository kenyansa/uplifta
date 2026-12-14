import { AuditRecordedV1, createEvent, type EventOf } from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createTestDatabase } from "@uplifta/test-utils";
import { outboxMigrations } from "../src/index.ts";

export type TestEvent = EventOf<typeof AuditRecordedV1>;

/** A real event (audit.recorded v1) for one aggregate and version. */
export function makeEvent(aggregateId: string, aggregateVersion = 1): TestEvent {
  return createEvent(AuditRecordedV1, {
    producer: "outbox-test",
    trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
    aggregate_id: aggregateId,
    aggregate_version: aggregateVersion,
    payload: {
      actor: { type: "service", id: "outbox-test" },
      action: "widget.changed",
      target: { type: "widget", id: aggregateId },
      before_hash: null,
      after_hash: "a".repeat(64),
      reason: null,
    },
  });
}

/** A fresh database with the outbox migrated. */
export async function outboxDatabase(adminUrl: string): Promise<{ url: string; pool: Pool }> {
  const url = await createTestDatabase(adminUrl, "outbox");
  await migrate({ url, sets: [outboxMigrations] });
  return { url, pool: createPool({ url, applicationName: "outbox-test" }) };
}
