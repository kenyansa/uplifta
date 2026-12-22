import { fileURLToPath } from "node:url";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { createKafkaConsumer, inboxMigrations } from "@uplifta/inbox";
import { authenticatorFor, runService, serviceConfig, serviceTokens } from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";
import { httpDonors } from "./gifts.ts";
import { TOPICS, insightsEvents, take } from "./models.ts";
import { consumerName } from "./rebuild.ts";

export const migrations = {
  name: "insights_svc",
  dir: fileURLToPath(new URL("../migrations/", import.meta.url)),
};
export const migrationSets: readonly MigrationSet[] = [migrations, inboxMigrations];

const setting = (name: string, otherwise: string) => {
  const value = process.env[name]?.trim() ?? "";
  return value === "" ? otherwise : value;
};

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "insights-svc", port: 4010 });
  const authenticate = authenticatorFor(config);
  const tokens = serviceTokens(config.service);
  const donors = httpDonors({
    baseUrl: setting("DONATION_SVC_URL", "http://127.0.0.1:4001"),
    token: () => tokens.for("donation-svc"),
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
      // A figure missed would be wrong until the next rebuild: never give up.
      const consumer = createKafkaConsumer({
        consumer: await consumerName(pool),
        // One for every generation: infra:up makes no topic for a rebuild's new name.
        deadLetterTopic: "dlq.insights-svc",
        brokers: config.kafkaBrokers,
        topics: TOPICS,
        pool,
        registry: insightsEvents,
        handler: take,
        retry: { attempts: Infinity },
        logger,
        onCrash: (error) => {
          throw error;
        },
      });
      onShutdown("kafka consumer", () => consumer.stop());
      await consumer.start();
      return buildApp({ version: config.version, logger, pool, authenticate, donors });
    },
  });
}
