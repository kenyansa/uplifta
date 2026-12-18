import { spawn } from "node:child_process";
import { trace } from "@opentelemetry/api";
import { AuditRecordedV1, encodeEvent } from "@uplifta/contracts";
import { withTransaction, type Pool } from "@uplifta/db";
import { createRelay, enqueue, kafkaPublisher, type OutboxMessage } from "@uplifta/outbox";
import { createTopics, readTopic, registerTestTracing, uniqueTopic } from "@uplifta/test-utils";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  createKafkaConsumer,
  type ConsumerResult,
  type KafkaConsumer,
  type KafkaConsumerOptions,
} from "../src/index.ts";
import {
  applyEffect,
  auditEvents,
  consumerDatabase,
  effectCount,
  makeEvent,
  type TestEvent,
} from "./helpers.ts";

let brokers: string[];
let url: string;
let pool: Pool;
const publisher = { current: undefined as ReturnType<typeof kafkaPublisher> | undefined };

beforeAll(async () => {
  brokers = inject("kafkaBrokers");
  ({ url, pool } = await consumerDatabase(inject("pgUrl")));
  publisher.current = kafkaPublisher({ brokers, clientId: "inbox-test" });
});
afterAll(async () => {
  await publisher.current?.close();
  await pool.end();
});

/** A fresh topic, its consumer's dead-letter topic, and a consumer name. */
async function setup(): Promise<{ topic: string; consumer: string; dlq: string }> {
  const topic = uniqueTopic("inbox");
  const consumer = `c-${topic.split(".")[1] ?? "x"}`;
  const dlq = `dlq.${consumer}`;
  await createTopics(brokers, [topic, dlq]);
  return { topic, consumer, dlq };
}

function message(topic: string, event: TestEvent): OutboxMessage {
  return {
    eventId: event.event_id,
    eventType: event.type,
    topic,
    key: event.aggregate_id,
    value: JSON.stringify(encodeEvent(AuditRecordedV1, event)),
    headers: {},
  };
}

/** Starts a consumer and resolves once `until` returns true for the results seen. */
async function consumeUntil(
  options: Partial<KafkaConsumerOptions<typeof AuditRecordedV1>> & {
    topic: string;
    consumer: string;
  },
  until: (results: ConsumerResult[]) => boolean,
): Promise<ConsumerResult[]> {
  const results: ConsumerResult[] = [];
  let done!: () => void;
  const finished = new Promise<void>((resolve) => (done = resolve));
  const { topic, ...overrides } = options;
  const kafka: KafkaConsumer = createKafkaConsumer({
    brokers,
    topics: [topic],
    pool,
    registry: auditEvents,
    handler: (client, event) => applyEffect(client, event),
    retry: { attempts: 3, baseDelayMs: 10 },
    sessionTimeoutMs: 6000,
    ...overrides,
    onResult: (result) => {
      results.push(result);
      if (until(results)) done();
    },
  });
  await kafka.start();
  const timeout = setTimeout(done, 45_000);
  await finished;
  clearTimeout(timeout);
  await kafka.stop();
  return results;
}

describe("Kafka consumer", () => {
  it("the same event delivered twice through Kafka: the effect happens once (PLAN 0.7)", async () => {
    const { topic, consumer } = await setup();
    const list = Array.from({ length: 5 }, (_, i) => makeEvent(`k-twice-${String(i)}`));
    await publisher.current?.publish(list.map((e) => message(topic, e)));
    await publisher.current?.publish(list.map((e) => message(topic, e))); // every event again

    const results = await consumeUntil({ topic, consumer }, (r) => r.length >= 10);
    expect(results.filter((r) => r.status === "processed")).toHaveLength(5);
    expect(results.filter((r) => r.status === "duplicate")).toHaveLength(5);
    for (const e of list) expect(await effectCount(pool, e.aggregate_id)).toBe(1);
  });

  it("commits offsets: a restarted consumer does not see handled messages again", async () => {
    const { topic, consumer } = await setup();
    const first = makeEvent("k-offsets-1");
    await publisher.current?.publish([message(topic, first)]);
    await consumeUntil({ topic, consumer }, (r) => r.length >= 1);

    const second = makeEvent("k-offsets-2");
    await publisher.current?.publish([message(topic, second)]);
    const results = await consumeUntil({ topic, consumer }, (r) => r.length >= 1);
    expect(results.map((r) => r.eventId)).toEqual([second.event_id]);
  });

  it("stops at once while a handler keeps failing, and loses nothing", async () => {
    const { topic, consumer } = await setup();
    const event = makeEvent("k-stop");
    await publisher.current?.publish([message(topic, event)]);

    let failed!: () => void;
    const failing = new Promise<void>((resolve) => (failed = resolve));
    const kafka = createKafkaConsumer({
      consumer,
      brokers,
      topics: [topic],
      pool,
      registry: auditEvents,
      handler: () => {
        failed();
        return Promise.reject(new Error("the database is down"));
      },
      retry: { attempts: Infinity, baseDelayMs: 60_000, maxDelayMs: 60_000 },
      sessionTimeoutMs: 6000,
    });
    await kafka.start();
    await failing;
    const started = Date.now();
    await kafka.stop();
    expect(Date.now() - started).toBeLessThan(20_000);

    const results = await consumeUntil({ topic, consumer }, (r) => r.length >= 1);
    expect(results.map((r) => [r.eventId, r.status])).toEqual([[event.event_id, "processed"]]);
  });

  // The group gives the dead consumer's partition away only after its session times out (6 s here).
  it(
    "a consumer killed after its commit, before the offset commit: redelivered, effect once",
    { timeout: 90_000 },
    async () => {
      const { topic, consumer } = await setup();
      const event = makeEvent("k-crash");
      await publisher.current?.publish([message(topic, event)]);

      const signal = await new Promise<string | null>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--conditions=@uplifta/source",
            new URL("./fixtures/consumer-process.ts", import.meta.url).pathname,
          ],
          {
            env: {
              ...process.env,
              PG_URL: url,
              BROKERS: brokers.join(","),
              TOPIC: topic,
              CONSUMER: consumer,
              KILL_AT: "after-process",
            },
            stdio: ["ignore", "inherit", "inherit"],
          },
        );
        child.on("error", reject);
        child.on("exit", (_, s) => {
          resolve(s);
        });
      });
      expect(signal).toBe("SIGKILL");
      expect(await effectCount(pool, "k-crash")).toBe(1); // it did commit before dying

      const results = await consumeUntil({ topic, consumer }, (r) => r.length >= 1);
      expect(results).toMatchObject([{ eventId: event.event_id, status: "duplicate" }]);
      expect(await effectCount(pool, "k-crash")).toBe(1);
    },
  );

  it("stops cleanly with more messages waiting, and the next consumer gets them", async () => {
    for (let round = 0; round < 5; round++) {
      const { topic, consumer } = await setup();
      const list = Array.from({ length: 30 }, (_, i) =>
        makeEvent(`k-wait-${String(round)}-${String(i)}`),
      );
      await publisher.current?.publish(list.map((e) => message(topic, e)));
      let began!: () => void;
      const first = new Promise<void>((resolve) => (began = resolve));
      const seen = new Set<string | undefined>();
      const kafka = createKafkaConsumer({
        consumer,
        brokers,
        topics: [topic],
        pool,
        registry: auditEvents,
        sessionTimeoutMs: 6000,
        onResult: ({ eventId }) => seen.add(eventId),
        handler: async (client, event) => {
          began();
          await applyEffect(client, event);
        },
      });
      await kafka.start();
      await first;
      await expect(kafka.stop()).resolves.toBeUndefined();

      // The topic has several partitions, so the last one sent need not come last.
      expect(seen.size).toBeLessThan(list.length);
      await consumeUntil({ topic, consumer }, (results) => {
        for (const { eventId } of results) seen.add(eventId);
        return seen.size === list.length;
      });
      for (const e of list) expect(await effectCount(pool, e.aggregate_id)).toBe(1);
    }
  });

  it("retries a failing handler, then dead-letters it and moves on", async () => {
    const { topic, consumer, dlq } = await setup();
    const bad = makeEvent("k-dlq-bad");
    const good = makeEvent("k-dlq-good");
    await publisher.current?.publish([message(topic, bad), message(topic, good)]);

    let attempts = 0;
    const results = await consumeUntil(
      {
        topic,
        consumer,
        handler: async (client, event) => {
          if (event.aggregate_id === "k-dlq-bad") {
            attempts += 1;
            throw new Error("ledger rejected it");
          }
          await applyEffect(client, event);
        },
      },
      (r) => r.length >= 2,
    );
    expect(results.map((r) => r.status)).toEqual(["dead_lettered", "processed"]);
    expect(attempts).toBe(3);
    expect(await effectCount(pool, "k-dlq-good")).toBe(1);

    const [dead] = await readTopic(brokers, dlq, { expected: 1, settleMs: 200 });
    expect(dead?.headers).toMatchObject({
      event_id: bad.event_id,
      dlq_consumer: consumer,
      dlq_reason: "handler_failed",
      dlq_error: "ledger rejected it",
      dlq_attempts: "3",
      dlq_topic: topic,
    });
    expect(dead?.value).toBe(message(topic, bad).value);
  });

  it("dead-letters a poison message at once, without retrying", async () => {
    const { topic, consumer, dlq } = await setup();
    const good = makeEvent("k-poison-good");
    await publisher.current?.publish([
      { ...message(topic, makeEvent("k-poison")), value: JSON.stringify({ not: "an event" }) },
      message(topic, good),
    ]);
    const results = await consumeUntil({ topic, consumer }, (r) => r.length >= 2);
    expect(results.map((r) => r.status)).toEqual(["dead_lettered", "processed"]);
    const [dead] = await readTopic(brokers, dlq, { expected: 1, settleMs: 200 });
    expect(dead?.headers).toMatchObject({ dlq_reason: "invalid_message", dlq_attempts: "1" });
  });

  it("continues the producer's trace: outbox -> relay -> Kafka -> handler (live broker)", async () => {
    const tracing = registerTestTracing();
    const { consumer } = await setup();
    await createTopics(brokers, [AuditRecordedV1.topic]);
    const event = makeEvent("k-trace");
    const producerTraceId = await tracing.tracer.startActiveSpan("api request", async (span) => {
      await withTransaction(pool, (client) => enqueue(client, AuditRecordedV1, event));
      span.end();
      return span.spanContext().traceId;
    });
    const relayPublisher = kafkaPublisher({ brokers, clientId: "inbox-trace-relay" });
    await createRelay({ pool, publisher: relayPublisher }).runOnce();
    await relayPublisher.close();

    let handlerTraceId: string | undefined;
    await consumeUntil(
      {
        topic: AuditRecordedV1.topic,
        consumer,
        handler: async (client, e) => {
          if (e.event_id === event.event_id)
            handlerTraceId = trace.getActiveSpan()?.spanContext().traceId;
          await applyEffect(client, e);
        },
      },
      (r) => r.some((x) => x.eventId === event.event_id),
    );
    expect(handlerTraceId).toBe(producerTraceId);
    const consumeSpan = tracing.exporter
      .getFinishedSpans()
      .find((s) => s.name === "consume audit.recorded");
    expect(consumeSpan?.spanContext().traceId).toBe(producerTraceId);
    expect(consumeSpan?.attributes).toMatchObject({
      "messaging.system": "kafka",
      "messaging.message.id": event.event_id,
    });
    await tracing.shutdown();
  });
});
