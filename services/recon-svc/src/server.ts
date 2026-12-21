import { fileURLToPath } from "node:url";
import { RAILS, type Rail } from "@uplifta/contracts";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { createKafkaConsumer, inboxMigrations } from "@uplifta/inbox";
import { createRelay, kafkaPublisher, outboxMigrations } from "@uplifta/outbox";
import { simulatedRails } from "@uplifta/rails";
import {
  authenticatorFor,
  runService,
  serviceConfig,
  serviceTokens,
  startDaily,
} from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";
import { TOPICS, noteNews, reconEvents } from "./copies.ts";
import { reconcile } from "./nightly.ts";
import { fetchStatementFrom, httpLedger } from "./peers.ts";
import type { Statements } from "./statements.ts";

export const migrations: MigrationSet = {
  name: "recon_svc",
  dir: fileURLToPath(new URL("../migrations/", import.meta.url)),
};
export const migrationSets: readonly MigrationSet[] = [
  outboxMigrations,
  inboxMigrations,
  migrations,
];

/** 05:00 in Nairobi: yesterday's statements are in by then. */
const NIGHTLY_HOUR_UTC = 2;

const setting = (name: string, otherwise: string) => {
  const value = process.env[name]?.trim() ?? "";
  return value === "" ? otherwise : value;
};

/** The rails that are their provider's sandbox, as payout-svc is told (PAYOUT_SANDBOXES). */
export function sandboxesFrom(value: string): Set<Rail> {
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  for (const name of names) {
    if (!Object.hasOwn(RAILS, name)) throw new Error(`PAYOUT_SANDBOXES: no rail ${name}`);
  }
  return new Set(names as Rail[]);
}

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "recon-svc", port: 4007 });
  const authenticate = authenticatorFor(config);
  const tokens = serviceTokens(config.service);
  const statements: Statements = {
    // Only to read statements with: no rail is called.
    parsers: simulatedRails({
      baseUrl: "http://127.0.0.1:1",
      secret: "recon-svc only reads statements and never calls a rail",
      callbackBaseUrl: "http://127.0.0.1:1",
    }),
    sandboxes: sandboxesFrom(setting("PAYOUT_SANDBOXES", "")),
    fetch: fetchStatementFrom({
      "rail-simulator": {
        baseUrl: setting("RAIL_SIMULATOR_URL", "http://127.0.0.1:4011"),
        token: () => tokens.for("rail-simulator"),
      },
      "payout-svc": {
        baseUrl: setting("PAYOUT_SVC_URL", "http://127.0.0.1:4004"),
        token: () => tokens.for("payout-svc"),
      },
    }),
  };
  const ledger = httpLedger({
    baseUrl: setting("LEDGER_SVC_URL", "http://127.0.0.1:4002"),
    token: () => tokens.for("ledger-svc"),
  });
  await runService({
    ...config,
    telemetry,
    start: async ({ logger, onShutdown }) => {
      await migrate({ url: config.databaseUrl, sets: migrationSets });
      const pool = createPool({
        url: config.databaseUrl,
        applicationName: config.service,
        onIdleError: (error) => {
          logger.warn({ err: error }, "idle database connection lost");
        },
      });
      onShutdown("postgres", () => pool.end());
      const publisher = kafkaPublisher({ brokers: config.kafkaBrokers, clientId: config.service });
      onShutdown("kafka", () => publisher.close());
      const relay = createRelay({ pool, publisher, logger });
      relay.start();
      onShutdown("outbox relay", () => relay.stop());
      // A payment missed here would be an exception that is not one: never give up.
      const consumer = createKafkaConsumer({
        consumer: config.service,
        brokers: config.kafkaBrokers,
        topics: TOPICS,
        pool,
        registry: reconEvents,
        handler: noteNews,
        retry: { attempts: Infinity },
        logger,
        onCrash: (error) => {
          throw error;
        },
      });
      onShutdown("kafka consumer", () => consumer.stop());
      await consumer.start();
      const nightly = startDaily(NIGHTLY_HOUR_UTC, () => reconcile(pool, statements, logger));
      onShutdown("nightly jobs", () => nightly.stop());
      return buildApp({ version: config.version, logger, pool, authenticate, ledger, statements });
    },
  });
}
