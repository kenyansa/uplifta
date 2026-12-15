import { events } from "@uplifta/contracts";
import { createPool, migrate, withTransaction, type Pool } from "@uplifta/db";
import { outboxMigrations } from "@uplifta/outbox";
import { createTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { canonicalJson, recordAudit, sha256Hex, type AuditEntry } from "../src/index.ts";

let pool: Pool;
beforeAll(async () => {
  const url = await createTestDatabase(inject("pgUrl"), "audit_client");
  await migrate({ url, sets: [outboxMigrations] });
  pool = createPool({ url, applicationName: "audit-client-test" });
});
beforeEach(() => pool.query("TRUNCATE outbox"));
afterAll(() => pool.end());

const entry: AuditEntry = {
  producer: "payout-svc",
  actor: { type: "user", id: "01a279e4-109b-7532-b57c-60635e4dbd60" },
  action: "payout_batch.approved",
  target: { type: "payout_batch", id: "batch-1" },
  before: { status: "draft", total: 5000n },
  after: { status: "approved", total: 5000n },
};

const recorded = async () => {
  const { rows } = await pool.query<{ payload: unknown }>("SELECT payload FROM outbox");
  return rows.map((row) => events.parse(row.payload));
};

describe("recordAudit", () => {
  it("sends who, what and the hashes, never the record", async () => {
    await recordAudit(pool, entry);
    expect(await recorded()).toEqual([
      expect.objectContaining({
        type: "audit.recorded",
        producer: "payout-svc",
        aggregate_id: "batch-1",
        payload: {
          actor: entry.actor,
          action: entry.action,
          target: entry.target,
          before_hash: sha256Hex(canonicalJson(entry.before)),
          after_hash: sha256Hex(canonicalJson(entry.after)),
          reason: null,
        },
      }),
    ]);
  });

  it("commits or rolls back with the change it describes", async () => {
    const attempt = withTransaction(pool, async (client) => {
      await recordAudit(client, entry);
      throw new Error("the change failed");
    });
    await expect(attempt).rejects.toThrow("the change failed");
    expect(await recorded()).toEqual([]);
  });

  it("refuses a record with PII, an email as actor, and scrubs the reason", async () => {
    const withPhone = { ...entry, after: { contact: { phone: "+254712345678" } } };
    await expect(recordAudit(pool, withPhone)).rejects.toThrow(/contact\.phone/);
    const email = { ...entry, actor: { type: "user" as const, id: "amina@example.org" } };
    await expect(recordAudit(pool, email)).rejects.toThrow(/never an email/);
    expect(await recorded()).toEqual([]);

    await recordAudit(pool, { ...entry, reason: "caller on +254712345678 asked" });
    const [event] = await recorded();
    expect(JSON.stringify(event)).not.toContain("254712345678");
    expect(event?.payload).toMatchObject({ reason: expect.stringContaining("asked") as string });
  });
});
