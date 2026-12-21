import { fileURLToPath } from "node:url";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { createKafkaConsumer, inboxMigrations } from "@uplifta/inbox";
import { authenticatorFor, runService, serviceConfig } from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";
import { TOPICS, noteNews, reconEvents } from "./copies.ts";

export const migrations: MigrationSet = {
  name: "recon_svc",
  dir: fileURLToPath(new URL("../migrations/", import.meta.url)),
};
export const migrationSets: readonly MigrationSet[] = [inboxMigrations, migrations];

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "recon-svc", port: 4007 });
  const authenticate = authenticatorFor(config);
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
      return buildApp({ version: config.version, logger, pool, authenticate });
    },
  });
}
