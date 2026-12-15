import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditRecordedV1, createEvent, uuidV7, type EventOf } from "@uplifta/contracts";
import { createPool, migrate, withTransaction, type Pool } from "@uplifta/db";
import { createOwnedTestDatabase } from "@uplifta/test-utils";
import { fileAnchorStore, type AnchorStore } from "../src/anchors.ts";
import { appendToChain } from "../src/chain.ts";
import { migrationSets } from "../src/server.ts";

export type AuditEvent = EventOf<typeof AuditRecordedV1>;

export interface TestChain {
  /** Connected as the service, with its real privileges. */
  pool: Pool;
  owner: Pool;
  anchors: AnchorStore;
  anchorDir: string;
  /** Adds an event the way the consumer does. */
  append(event?: AuditEvent): Promise<boolean>;
  /** Runs SQL as someone who owns the table and has switched its protection off. */
  tamper(sql: string, values?: unknown[]): Promise<void>;
  close(): Promise<void>;
}

export async function startChain(adminUrl: string): Promise<TestChain> {
  const { url, ownerUrl } = await createOwnedTestDatabase(adminUrl, "audit_svc");
  await migrate({ url: ownerUrl, sets: migrationSets });
  const pool = createPool({ url, applicationName: "audit-test", max: 20 });
  const owner = createPool({ url: ownerUrl, applicationName: "audit-test-owner", max: 2 });
  const anchorDir = await mkdtemp(join(tmpdir(), "audit-anchors-"));
  return {
    pool,
    owner,
    anchors: fileAnchorStore(anchorDir),
    anchorDir,
    append: (event = auditEvent()) =>
      withTransaction(pool, (client) => appendToChain(client, event)),
    tamper: (sql, values = []) =>
      withTransaction(owner, async (client) => {
        await client.query("ALTER TABLE audit_events DISABLE TRIGGER append_only");
        await client.query(sql, values);
        await client.query("ALTER TABLE audit_events ENABLE TRIGGER append_only");
      }),
    close: async () => {
      await pool.end();
      await owner.end();
      await rm(anchorDir, { recursive: true, force: true });
    },
  };
}

export function auditEvent(payload: Partial<AuditEvent["payload"]> = {}): AuditEvent {
  const id = uuidV7();
  return createEvent(AuditRecordedV1, {
    producer: "payout-svc",
    trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
    aggregate_id: id,
    aggregate_version: 1,
    payload: {
      actor: { type: "user", id: "approver-1" },
      action: "payout_batch.approved",
      target: { type: "payout_batch", id },
      before_hash: "a".repeat(64),
      after_hash: "b".repeat(64),
      reason: "within budget",
      ...payload,
    },
  });
}
