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
