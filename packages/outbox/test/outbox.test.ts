import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { trace } from "@opentelemetry/api";
import { AuditRecordedV1, events } from "@uplifta/contracts";
import { withTransaction, type Pool } from "@uplifta/db";
import { contextFromKafkaHeaders } from "@uplifta/logger";
import {
  createTopics,
  readTopic,
  registerTestTracing,
  type ReadMessage,
} from "@uplifta/test-utils";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  createRelay,
  enqueue,
  enqueueAll as enqueueMany,
  kafkaPublisher,
  prepare,
  pruneOutbox,
  type Publisher,
  type Relay,
} from "../src/index.ts";
import { makeEvent, outboxDatabase, type TestEvent } from "./helpers.ts";

const TOPIC = AuditRecordedV1.topic;
let brokers: string[];
let url: string;
let pool: Pool;
let publisher: Publisher & { close(): Promise<void> };

beforeAll(async () => {
  brokers = inject("kafkaBrokers");
  await createTopics(brokers, [TOPIC]);
  ({ url, pool } = await outboxDatabase(inject("pgUrl")));
  publisher = kafkaPublisher({ brokers, clientId: "outbox-test" });
});
afterAll(async () => {
  await publisher.close();
  await pool.end();
});

async function enqueueAll(list: TestEvent[]): Promise<void> {
  await withTransaction(pool, async (client) => {
    for (const event of list) await enqueue(client, AuditRecordedV1, event);
  });
}

function read(list: TestEvent[], settleMs?: number): Promise<ReadMessage[]> {
  const ids = new Set(list.map((e) => e.event_id));
  return readTopic(brokers, TOPIC, {
    expected: list.length,
    match: (m) => ids.has(m.headers["event_id"] ?? ""),
    ...(settleMs === undefined ? {} : { settleMs }),
  });
}

function countById(messages: ReadMessage[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const m of messages) {
    const id = m.headers["event_id"] ?? "";
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

async function unpublished(): Promise<bigint> {
  const { rows } = await pool.query<{ n: bigint }>(
    "SELECT count(*) AS n FROM outbox WHERE published_at IS NULL",
  );
  return rows[0]?.n ?? -1n;
}

/** Runs a relay until the outbox is empty. Returns how many events it sent. */
async function drain(relay: Relay): Promise<number> {
  let total = 0;
  for (;;) {
    const sent = await relay.runOnce();
    total += sent;
    if (sent === 0) {
      if ((await unpublished()) === 0n) return total;
      await sleep(5); // another relay holds the remaining aggregates
    }
  }
}

const versionOf = (m: ReadMessage) =>
  (JSON.parse(m.value) as { aggregate_version: number }).aggregate_version;

/** Runs the relay in a child process; resolves with its exit signal or stdout. */
function relayProcess(
  killAt?: "after-claim" | "after-publish",
): Promise<{ signal: string | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--conditions=@uplifta/source",
        new URL("./fixtures/relay-process.ts", import.meta.url).pathname,
      ],
      {
        env: { ...process.env, PG_URL: url, BROKERS: brokers.join(","), KILL_AT: killAt ?? "" },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.on("error", reject);
    child.on("exit", (_, signal) => {
      resolve({ signal, out: out.trim() });
    });
  });
}

describe("enqueue", () => {
  it("stores the event in the caller's transaction: rolled back means never sent", async () => {
    const event = makeEvent("agg-rollback");
    await expect(
      withTransaction(pool, async (client) => {
        await enqueue(client, AuditRecordedV1, event);
        throw new Error("business rule failed");
      }),
    ).rejects.toThrow("business rule failed");
    const { rows } = await pool.query("SELECT 1 FROM outbox WHERE event_id = $1", [event.event_id]);
    expect(rows).toEqual([]);
  });

  it("stores many at once, in the order they were given", async () => {
    const given = Array.from({ length: 50 }, (_, n) => makeEvent(`agg-many-${String(n % 3)}`));
    await withTransaction(pool, (client) =>
      enqueueMany(
        client,
        given.map((event) => prepare(AuditRecordedV1, event)),
      ),
    );
    const { rows } = await pool.query<{ event_id: string; payload: unknown; seq: string }>(
      "DELETE FROM outbox WHERE message_key LIKE 'agg-many-%' RETURNING event_id, payload, seq",
    );
    const stored = rows.sort((a, b) => Number(a.seq) - Number(b.seq));
    expect(stored.map(({ event_id }) => event_id)).toEqual(given.map(({ event_id }) => event_id));
    expect(stored[0]?.payload).toMatchObject({ event_id: given[0]?.event_id });
  });

  it("refuses an invalid event before it reaches the outbox", async () => {
    const bad = { ...makeEvent("agg-bad"), trace_id: "nope" };
    await expect(
      withTransaction(pool, (c) => enqueue(c, AuditRecordedV1, bad)),
    ).rejects.toMatchObject({
      code: "INVALID_EVENT",
    });
  });
});

describe("relay", () => {
  it("publishes the wire event, keyed by aggregate, and marks it sent", async () => {
    const event = makeEvent("agg-basic");
    await enqueueAll([event]);
    const relay = createRelay({ pool, publisher });
    expect(await relay.runOnce()).toBe(1);
    expect(await relay.runOnce()).toBe(0);

    const [message] = await read([event]);
    expect(message?.key).toBe("agg-basic");
    expect(message?.headers).toMatchObject({
      event_id: event.event_id,
      event_type: "audit.recorded",
    });
    // What arrives parses with the contracts registry back to the same event.
    expect(events.parse(JSON.parse(message?.value ?? "null"))).toEqual(event);
  });

  it("carries the producer's trace to the consumer through Kafka headers", async () => {
    const tracing = registerTestTracing();
    const event = makeEvent("agg-trace");
    const traceId = await tracing.tracer.startActiveSpan("handle request", async (span) => {
      await enqueueAll([event]);
      span.end();
      return span.spanContext().traceId;
    });
    await createRelay({ pool, publisher }).runOnce();
    const [message] = await read([event]);
    const continued = trace.getSpanContext(contextFromKafkaHeaders(message?.headers));
    expect(continued?.traceId).toBe(traceId);
    await tracing.shutdown();
  });

  it("keeps an event whose publish failed, records the error, and sends it next time", async () => {
    const event = makeEvent("agg-flaky");
    await enqueueAll([event]);
    const failing: Publisher = { publish: () => Promise.reject(new Error("broker unavailable")) };
    await expect(createRelay({ pool, publisher: failing }).runOnce()).rejects.toThrow(
      "broker unavailable",
    );
    const { rows } = await pool.query<{
      attempts: number;
      last_error: string;
      published_at: Date | null;
    }>("SELECT attempts, last_error, published_at FROM outbox WHERE event_id = $1", [
      event.event_id,
    ]);
    expect(rows[0]).toMatchObject({
      attempts: 1,
      last_error: "broker unavailable",
      published_at: null,
    });

    expect(await createRelay({ pool, publisher }).runOnce()).toBe(1);
    expect(countById(await read([event])).get(event.event_id)).toBe(1);
  });

  it("start() publishes new events on its own until stop()", async () => {
    const relay = createRelay({ pool, publisher, pollIntervalMs: 50 });
    relay.start();
    const event = makeEvent("agg-loop");
    await enqueueAll([event]);
    expect((await read([event])).length).toBe(1);
    await relay.stop();
  });
});

// The three proofs PLAN 0.7 asks for (ADR-0004).
describe("delivery guarantees", () => {
  it("a relay killed after claiming rows, before publishing: the event is still delivered, once", async () => {
    await createRelay({ pool, publisher }).runOnce(); // start from an empty outbox
    const list = Array.from({ length: 5 }, (_, i) => makeEvent(`agg-kill-claim-${String(i)}`));
    await enqueueAll(list);

    const killed = await relayProcess("after-claim");
    expect(killed.signal).toBe("SIGKILL");
    expect(await unpublished()).toBe(5n); // the dead relay's locks died with its connection

    const restarted = await relayProcess();
    expect(restarted).toEqual({ signal: null, out: "5" });
    const counts = countById(await read(list));
    expect([...counts.values()]).toEqual([1, 1, 1, 1, 1]);
  });

  it("a relay killed after Kafka acknowledged, before marking: delivered again (at least once)", async () => {
    await createRelay({ pool, publisher }).runOnce();
    const list = Array.from({ length: 3 }, (_, i) => makeEvent(`agg-kill-publish-${String(i)}`));
    await enqueueAll(list);

    expect((await relayProcess("after-publish")).signal).toBe("SIGKILL");
    expect(await unpublished()).toBe(3n);
    expect((await relayProcess()).out).toBe("3");

    // Each event is on the topic twice. This is the case the inbox exists for.
    const counts = countById(await read(list.concat(list)));
    expect([...counts.values()]).toEqual([2, 2, 2]);
    expect(await unpublished()).toBe(0n);
  });

  it("relays running together publish each event once, in order per aggregate", async () => {
    await createRelay({ pool, publisher }).runOnce();
    const aggregates = Array.from({ length: 40 }, (_, i) => `agg-race-${String(i)}`);
    const list = aggregates.flatMap((a) =>
      Array.from({ length: 10 }, (_, v) => makeEvent(a, v + 1)),
    );
    // Interleave aggregates, in version order within each, like real traffic.
    const interleaved = Array.from({ length: 10 }, (_, v) =>
      aggregates.map((_, a) => list[a * 10 + v]),
    ).flat();
    await enqueueAll(interleaved.filter((e): e is TestEvent => e !== undefined));
    // With statistics, Postgres scans the outbox index in order: the plan
    // under which a per-row lock check once let a relay send v7 before v3.
    await pool.query("ANALYZE outbox");

    const publishers = Array.from({ length: 4 }, (_, i) =>
      kafkaPublisher({ brokers, clientId: `race-${String(i)}` }),
    );
    const relays = publishers.map((p) => createRelay({ pool, publisher: p, batchSize: 7 }));
    const sent = await Promise.all(relays.map(drain));
    expect(sent.reduce((a, b) => a + b, 0)).toBe(400);
    expect(sent.filter((n) => n > 0).length).toBeGreaterThan(1); // they really shared the work

    const messages = await read(list);
    expect(messages).toHaveLength(400);
    expect(new Set(countById(messages).values())).toEqual(new Set([1]));
    // Per aggregate, versions arrive 1..10 in order.
    for (const aggregate of aggregates) {
      const versions = messages
        .filter((m) => m.key === aggregate)
        .sort((a, b) => (a.offset < b.offset ? -1 : 1))
        .map(versionOf);
      expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    }
    await Promise.all(publishers.map((p) => p.close()));
  });
});

describe("per-aggregate order", () => {
  it("never sends an aggregate's later events while another relay is sending its earlier ones", async () => {
    await drain(createRelay({ pool, publisher }));
    const x = Array.from({ length: 4 }, (_, v) => makeEvent("agg-order-x", v + 1));
    const y = makeEvent("agg-order-y");
    await enqueueAll([...x, y]);

    // Another relay, mid-way through sending x v1: it holds x's key lock
    // and has v1 claimed, not yet marked sent.
    const other = await pool.connect();
    await other.query("BEGIN");
    // 2828 (0x0b0c) is the relay's key-lock namespace.
    await other.query("SELECT pg_advisory_xact_lock(2828, hashtext('agg-order-x'))");
    await other.query("SELECT seq FROM outbox WHERE event_id = $1 FOR UPDATE", [x[0]?.event_id]);

    // This relay may send y, and nothing of x.
    const seen: string[] = [];
    const recording: Publisher = {
      publish: async (ms) => {
        seen.push(
          ...ms.map((m) => `${m.key}@${String(versionOf({ value: m.value } as ReadMessage))}`),
        );
        await publisher.publish(ms);
      },
    };
    expect(await createRelay({ pool, publisher: recording }).runOnce()).toBe(1);
    expect(seen).toEqual(["agg-order-y@1"]);

    // The other relay finishes v1 and commits; now v2..v4 follow, in order.
    await other.query("UPDATE outbox SET published_at = now() WHERE event_id = $1", [
      x[0]?.event_id,
    ]);
    await other.query("COMMIT");
    other.release();
    await drain(createRelay({ pool, publisher: recording }));
    expect(seen).toEqual(["agg-order-y@1", "agg-order-x@2", "agg-order-x@3", "agg-order-x@4"]);
  });
});

describe("per-aggregate order, when a row is skipped", () => {
  it("never lets a later event overtake an earlier one that SKIP LOCKED passed over", async () => {
    await drain(createRelay({ pool, publisher }));
    const x = Array.from({ length: 4 }, (_, v) => makeEvent("agg-skip-x", v + 1));
    await enqueueAll(x);

    // x v1 is row-locked by a transaction that does not hold x's key lock,
    // so the claim's SKIP LOCKED passes over it. Without the guard, v2..v4
    // would be sent ahead of v1: the bug the race test first caught.
    const blocker = await pool.connect();
    await blocker.query("BEGIN");
    await blocker.query("SELECT seq FROM outbox WHERE event_id = $1 FOR UPDATE", [x[0]?.event_id]);

    const seen: number[] = [];
    const recording: Publisher = {
      publish: async (ms) => {
        seen.push(...ms.map((m) => versionOf({ value: m.value } as ReadMessage)));
        await publisher.publish(ms);
      },
    };
    expect(await createRelay({ pool, publisher: recording }).runOnce()).toBe(0);
    expect(seen).toEqual([]);

    await blocker.query("COMMIT");
    blocker.release();
    await drain(createRelay({ pool, publisher: recording }));
    expect(seen).toEqual([1, 2, 3, 4]);
  });
});

describe("pruneOutbox", () => {
  it("deletes published rows older than the retention, and never unpublished ones", async () => {
    await createRelay({ pool, publisher }).runOnce();
    const old = makeEvent("agg-prune-old");
    const pending = makeEvent("agg-prune-pending");
    await enqueueAll([old]);
    await createRelay({ pool, publisher }).runOnce();
    await pool.query(
      "UPDATE outbox SET published_at = now() - interval '8 days', created_at = now() - interval '8 days' WHERE event_id = $1",
      [old.event_id],
    );
    await pool.query(
      "UPDATE outbox SET created_at = now() - interval '30 days' WHERE published_at IS NULL",
    );
    await enqueueAll([pending]);
    await pool.query(
      "UPDATE outbox SET created_at = now() - interval '30 days' WHERE event_id = $1",
      [pending.event_id],
    );

    const deleted = await pruneOutbox(pool, { retentionDays: 7 });
    expect(deleted).toBeGreaterThanOrEqual(1);
    const { rows } = await pool.query<{ event_id: string }>(
      "SELECT event_id FROM outbox WHERE event_id = ANY($1)",
      [[old.event_id, pending.event_id]],
    );
    expect(rows.map((r) => r.event_id)).toEqual([pending.event_id]);
  });
});
