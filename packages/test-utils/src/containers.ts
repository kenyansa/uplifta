// Real Postgres and Redpanda for integration tests (Testcontainers).
//
// Start them once per test project in a Vitest globalSetup, hand the
// addresses to the tests with `provide`, and give each test file its own
// database with `createTestDatabase`, so files never share state.
import { randomBytes } from "node:crypto";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { RedpandaContainer } from "@testcontainers/redpanda";
import pg from "pg";
import { POSTGRES_IMAGE, REDPANDA_IMAGE } from "./images.ts";

export interface Running {
  stop(): Promise<void>;
}

/** Starts Postgres. `url` is a superuser URL to its `postgres` database. */
export async function startPostgres(): Promise<Running & { url: string }> {
  const container = await new PostgreSqlContainer(POSTGRES_IMAGE)
    .withDatabase("postgres")
    // Tests create many short-lived connections; keep the default generous.
    .withCommand(["postgres", "-c", "max_connections=300", "-c", "fsync=off"])
    .start();
  return {
    url: container.getConnectionUri(),
    stop: async () => {
      await container.stop();
    },
  };
}

/** Starts a single-node Redpanda (Kafka API). */
export async function startRedpanda(): Promise<Running & { brokers: string[] }> {
  const container = await new RedpandaContainer(REDPANDA_IMAGE).start();
  return {
    brokers: [container.getBootstrapServers()],
    stop: async () => {
      await container.stop();
    },
  };
}

/** Creates an empty database and returns its URL. `prefix` makes logs readable. */
export async function createTestDatabase(adminUrl: string, prefix = "test"): Promise<string> {
  const name = `${prefix.replace(/[^a-z0-9_]/gi, "_").toLowerCase()}_${randomBytes(4).toString("hex")}`;
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(`CREATE DATABASE ${name}`);
  } finally {
    await client.end();
  }
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

/** A unique topic name, so test files never read each other's messages. */
export function uniqueTopic(prefix = "test"): string {
  return `${prefix}.${randomBytes(4).toString("hex")}`;
}

/** Creates topics (idempotent: existing ones are left alone). */
export async function createTopics(
  brokers: string[],
  topics: string[],
  partitions = 3,
): Promise<void> {
  const { Admin } = await import("@platformatic/kafka");
  const admin = new Admin({ clientId: "test-utils", bootstrapBrokers: brokers });
  try {
    const existing = new Set(await admin.listTopics());
    const missing = topics.filter((t) => !existing.has(t));
    if (missing.length > 0) await admin.createTopics({ topics: missing, partitions, replicas: 1 });
  } finally {
    await admin.close();
  }
}

export interface ReadMessage {
  key: string;
  value: string;
  headers: Record<string, string>;
  partition: number;
  offset: bigint;
}

/**
 * Reads a topic from the start until `expected` matching messages have
 * arrived, then keeps reading for `settleMs` more to catch any extra
 * (duplicate) ones. Returns the matching messages. Fails if `expected` are
 * not there within `timeoutMs`. `match` lets tests that share a topic count
 * only their own messages.
 */
export async function readTopic(
  brokers: string[],
  topic: string,
  options: {
    expected: number;
    match?: (m: ReadMessage) => boolean;
    timeoutMs?: number;
    settleMs?: number;
  },
): Promise<ReadMessage[]> {
  const { Consumer, stringDeserializers } = await import("@platformatic/kafka");
  const consumer = new Consumer({
    clientId: "test-utils-reader",
    groupId: `reader-${randomBytes(4).toString("hex")}`,
    bootstrapBrokers: brokers,
    deserializers: stringDeserializers,
  });
  const messages: ReadMessage[] = [];
  try {
    const stream = await consumer.consume({
      topics: [topic],
      mode: "earliest",
      autocommit: false,
      maxWaitTime: 200,
    });
    const deadline = Date.now() + (options.timeoutMs ?? 30_000);
    let settleUntil: number | undefined;
    await new Promise<void>((resolve, reject) => {
      const timer = setInterval(() => {
        const now = Date.now();
        if (settleUntil !== undefined && now >= settleUntil) finish();
        else if (settleUntil === undefined && now >= deadline) {
          finish(
            new Error(
              `readTopic(${topic}): got ${String(messages.length)} of ${String(options.expected)}`,
            ),
          );
        }
      }, 50);
      const finish = (error?: Error) => {
        clearInterval(timer);
        stream.removeAllListeners("data");
        if (error) reject(error);
        else resolve();
      };
      stream.on("data", (m) => {
        const message: ReadMessage = {
          key: m.key,
          value: m.value,
          headers: Object.fromEntries(m.headers),
          partition: m.partition,
          offset: m.offset,
        };
        if (options.match && !options.match(message)) return;
        messages.push(message);
        if (settleUntil === undefined && messages.length >= options.expected) {
          settleUntil = Date.now() + (options.settleMs ?? 1500);
        }
      });
      stream.on("error", (e: Error) => {
        finish(e);
      });
    });
    await stream.close();
  } finally {
    await consumer.close(true);
  }
  return messages;
}
