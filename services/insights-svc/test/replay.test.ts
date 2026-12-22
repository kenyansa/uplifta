// Dropping the read models and replaying the topics gives the same numbers
// (PLAN 4.4, ADR-0014), through a real Kafka.
import { encodeEvent, events } from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createKafkaConsumer } from "@uplifta/inbox";
import { createLogger } from "@uplifta/logger";
import { kafkaPublisher } from "@uplifta/outbox";
import { createTestDatabase, createTopics } from "@uplifta/test-utils";
import { afterAll, expect, inject, it } from "vitest";
import { publicImpact } from "../src/figures.ts";
import { TOPICS, insightsEvents, take } from "../src/models.ts";
import { READ_MODELS, consumerName, rebuild } from "../src/rebuild.ts";
import { migrationSets } from "../src/server.ts";
import { story } from "./story.ts";

const logger = createLogger({ service: "insights-svc", level: "silent" });
let pool: Pool | undefined;
afterAll(async () => {
  await pool?.end();
});

async function snapshot(db: Pool): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of READ_MODELS) {
    out[table] = (await db.query(`SELECT * FROM ${table} t ORDER BY t::text`)).rows;
  }
  return out;
}

/** Runs a consumer until the inbox holds every event of the story. */
async function consume(db: Pool, brokers: string[], expected: number): Promise<void> {
  const name = await consumerName(db);
  const consumer = createKafkaConsumer({
    consumer: name,
    brokers,
    topics: TOPICS,
    pool: db,
    registry: insightsEvents,
    handler: take,
    deadLetterTopic: "dlq.insights-svc",
    logger,
  });
  await consumer.start();
  try {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const { rows } = await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM inbox WHERE consumer = $1",
        [name],
      );
      if ((rows[0]?.n ?? 0) >= expected) return;
      if (Date.now() > deadline)
        throw new Error(`only ${String(rows[0]?.n)} of ${String(expected)}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  } finally {
    await consumer.stop();
  }
}

it("builds the same models again from the start of every topic", async () => {
  const brokers = inject("kafkaBrokers");
  await createTopics(brokers, [...TOPICS, "dlq.insights-svc"]);
  const url = await createTestDatabase(inject("pgUrl"), "insights_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "insights-replay-test" });

  const { events: told } = story();
  const publisher = kafkaPublisher({ brokers, clientId: "insights-replay-test" });
  try {
    await publisher.publish(
      told.map((event) => {
        const definition = events.find(event.type, event.version);
        if (definition === undefined) throw new Error(event.type);
        return {
          eventId: event.event_id,
          eventType: event.type,
          topic: definition.topic,
          key: event.aggregate_id,
          value: JSON.stringify(encodeEvent(definition, event as never)),
          headers: {},
        };
      }),
    );
  } finally {
    await publisher.close();
  }

  await consume(pool, brokers, told.length);
  const first = await snapshot(pool);
  const figures = await publicImpact(pool);
  expect(figures.beneficiaries).toBe(14);

  expect(await rebuild(pool)).toBe("insights-svc-g2");
  expect((await snapshot(pool))["transfers"]).toEqual([]);
  await consume(pool, brokers, told.length);
  expect(await snapshot(pool)).toEqual(first);
  expect(await publicImpact(pool)).toEqual(figures);
});
