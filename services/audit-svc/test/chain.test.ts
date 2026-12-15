import { AuditRecordedV1, createRegistry, encodeEvent } from "@uplifta/contracts";
import { processOnce } from "@uplifta/inbox";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import { CHAIN_COLUMNS, GENESIS, appendToChain, rowHash, type ChainRow } from "../src/chain.ts";
import { verifyChain } from "../src/verify.ts";
import { auditEvent, startChain, type AuditEvent, type TestChain } from "./helpers.ts";

let chain: TestChain;
let events: AuditEvent[];

beforeEach(async () => {
  chain = await startChain(inject("pgUrl"));
  events = Array.from({ length: 5 }, () => auditEvent());
  for (const event of events) await chain.append(event);
});
afterEach(() => chain.close());

const verify = (batchSize?: number) => verifyChain(chain.pool, chain.anchors, batchSize);
const idOf = (seq: number) => events[seq - 1]?.event_id ?? "";
const brokenAt = (seq: number, reason: string, eventId: string | null = idOf(seq)) => ({
  intact: false,
  firstBreak: { seq: BigInt(seq), eventId, reason },
});

async function anchorHead(): Promise<void> {
  const { head } = await verify();
  if (head === null) throw new Error("nothing to anchor");
  await chain.anchors.save({ ...head, anchoredAt: new Date().toISOString() });
}

/** Recomputes every hash from a row on, as a careful forger would. */
async function rehashFrom(first: number): Promise<void> {
  const { rows } = await chain.pool.query<ChainRow & { hash: string }>(
    `SELECT ${CHAIN_COLUMNS}, hash FROM audit_events ORDER BY audit_events.seq`,
  );
  let previous = rows[first - 2]?.hash ?? GENESIS;
  for (const { hash: _, ...row } of rows.slice(first - 1)) {
    const forged = { ...row, prev_hash: previous };
    previous = rowHash(forged);
    await chain.tamper("UPDATE audit_events SET prev_hash = $2, hash = $3 WHERE seq = $1", [
      row.seq,
      forged.prev_hash,
      previous,
    ]);
  }
}

describe("a sound chain", () => {
  it("is intact, however it is read", async () => {
    for (const batchSize of [1, 2, 5, 1000]) {
      const result = await verify(batchSize);
      expect(result).toMatchObject({ intact: true, checkedRows: 5n, firstBreak: null });
      expect(result.head?.seq).toBe(5n);
    }
  });

  it("is intact when empty", async () => {
    await chain.tamper("DELETE FROM audit_events");
    expect(await verify()).toMatchObject({ intact: true, checkedRows: 0n, head: null });
  });

  it("stays one chain when many events arrive at once", async () => {
    await Promise.all(Array.from({ length: 60 }, () => chain.append()));
    expect(await verify()).toMatchObject({ intact: true, checkedRows: 65n });
  });

  it("keeps text that Postgres cannot store, and times finer than it can, verifiable", async () => {
    const odd = auditEvent({ reason: "nul \0, half a pair \ud83d, whole \u{1f600}, é" });
    await chain.append({ ...odd, occurred_at: "2026-12-15T10:00:00.123456789Z" });
    await chain.append(auditEvent({ before_hash: null, after_hash: null, reason: null }));
    expect(await verify()).toMatchObject({ intact: true, checkedRows: 7n });
  });
});

describe("the same event twice", () => {
  const registry = createRegistry([AuditRecordedV1]);
  const deliver = (event: AuditEvent, consumer: string) =>
    processOnce(chain.pool, {
      consumer,
      registry,
      message: {
        topic: AuditRecordedV1.topic,
        partition: 0,
        offset: 0n,
        value: JSON.stringify(encodeEvent(AuditRecordedV1, event)),
        headers: {},
      },
      handler: async (client, received) => {
        await appendToChain(client, received);
      },
    });

  it("adds one row", async () => {
    const event = auditEvent();
    expect(await deliver(event, "audit-svc")).toBe("processed");
    expect(await deliver(event, "audit-svc")).toBe("duplicate");
    expect(await verify()).toMatchObject({ intact: true, checkedRows: 6n });
  });

  it("adds one row even if the inbox has forgotten it", async () => {
    const event = auditEvent();
    await deliver(event, "audit-svc");
    await Promise.all([deliver(event, "replay-1"), deliver(event, "replay-2")]);
    expect(await verify()).toMatchObject({ intact: true, checkedRows: 6n });
  });
});

describe("tampering", () => {
  it("in any column of a row is reported as that exact row", async () => {
    const { rows: columns } = await chain.owner.query<{ name: string; type: string }>(
      `SELECT column_name AS name, data_type AS type FROM information_schema.columns
       WHERE table_name = 'audit_events' AND column_name <> 'seq'`,
    );
    expect(columns.length).toBe(17);
    for (const { name, type } of columns) {
      const edit = name.endsWith("hash")
        ? `repeat('c', 64)`
        : {
            uuid: "gen_random_uuid()",
            text: `${name} || ' '`,
            bigint: `${name} + 1`,
            // The smallest change there is.
            "timestamp with time zone": `${name} + interval '1 microsecond'`,
          }[type];
      if (edit === undefined) throw new Error(`no edit for ${name} ${type}`);
      const { rows } = await chain.pool.query<{ before: string; id: string }>(
        `SELECT ${name}::text AS before, event_id AS id FROM audit_events WHERE seq = 3`,
      );
      await chain.tamper(`UPDATE audit_events SET ${name} = ${edit} WHERE seq = 3`);
      const result = await verify();
      expect(result.firstBreak, name).toMatchObject({ seq: 3n, reason: "row_changed" });
      if (name !== "event_id") expect(result.firstBreak?.eventId).toBe(idOf(3));
      await chain.tamper(`UPDATE audit_events SET ${name} = $1::text::${type} WHERE seq = 3`, [
        rows[0]?.before,
      ]);
      expect((await verify()).intact, `${name} restored`).toBe(true);
    }
  });

  it("with a reason taken out is reported", async () => {
    await chain.tamper("UPDATE audit_events SET reason = NULL WHERE seq = 5");
    expect(await verify()).toMatchObject(brokenAt(5, "row_changed"));
  });

  it("with the row's own hash recomputed is still reported, as the replaced row", async () => {
    await chain.tamper("UPDATE audit_events SET actor_id = 'somebody-else' WHERE seq = 3");
    const { rows } = await chain.pool.query<ChainRow>(
      `SELECT ${CHAIN_COLUMNS} FROM audit_events WHERE seq = 3`,
    );
    const [row] = rows;
    if (row === undefined) throw new Error("no row");
    await chain.tamper("UPDATE audit_events SET hash = $1 WHERE seq = 3", [rowHash(row)]);
    expect(await verify()).toMatchObject(brokenAt(3, "row_replaced"));
  });

  it("by deleting or renumbering a row is reported as the missing row", async () => {
    await chain.tamper("UPDATE audit_events SET seq = 100 WHERE seq = 4");
    expect(await verify()).toMatchObject(brokenAt(4, "row_missing", null));
    await chain.tamper("DELETE FROM audit_events WHERE seq = 1");
    expect(await verify()).toMatchObject(brokenAt(1, "row_missing", null));
  });

  it("by deleting the newest rows is caught by the anchor, and only by it", async () => {
    const empty = { ...chain.anchors, list: () => Promise.resolve([]) };
    await anchorHead();
    await chain.tamper("DELETE FROM audit_events WHERE seq > 3");
    expect((await verifyChain(chain.pool, empty)).intact).toBe(true);
    expect(await verify()).toMatchObject(brokenAt(4, "row_missing", null));
  });

  it("by rewriting the chain with new hashes is caught by the anchor, and only by it", async () => {
    const empty = { ...chain.anchors, list: () => Promise.resolve([]) };
    await anchorHead();
    await chain.append();
    await chain.tamper("UPDATE audit_events SET actor_id = 'somebody-else' WHERE seq = 2");
    await rehashFrom(2);
    expect((await verifyChain(chain.pool, empty)).intact).toBe(true);
    expect(await verify()).toMatchObject(brokenAt(5, "anchor_mismatch"));
  });
});

describe("audit_events is append-only", () => {
  const changes = [
    "UPDATE audit_events SET reason = 'x'",
    "DELETE FROM audit_events",
    "TRUNCATE audit_events",
  ];
  it.each(changes)("the service may not: %s", async (sql) => {
    await expect(chain.pool.query(sql)).rejects.toMatchObject({ code: "42501" });
  });
  it.each(changes)("a trigger stops even the owner: %s", async (sql) => {
    await expect(chain.owner.query(sql)).rejects.toMatchObject({ code: "23001" });
  });
});
