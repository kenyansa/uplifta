import { fileURLToPath } from "node:url";
import { donationEvents } from "@uplifta/contracts";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { createKafkaConsumer, inboxMigrations } from "@uplifta/inbox";
import { createRelay, kafkaPublisher, outboxMigrations } from "@uplifta/outbox";
import { authenticatorFor, runService, serviceConfig, startDaily } from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";
import { noteSignal, riskEvents } from "./cases.ts";
import { forget, notePayment } from "./screening.ts";

export const migrationSets: readonly MigrationSet[] = [
  outboxMigrations,
  inboxMigrations,
  { name: "risk_svc", dir: fileURLToPath(new URL("../migrations/", import.meta.url)) },
];

const NIGHTLY_HOUR_UTC = 2;

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "risk-svc", port: 4003 });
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
      const publisher = kafkaPublisher({ brokers: config.kafkaBrokers, clientId: config.service });
      onShutdown("kafka", () => publisher.close());
      const relay = createRelay({ pool, publisher, logger });
      relay.start();
      onShutdown("outbox relay", () => relay.stop());
      const nightly = startDaily(NIGHTLY_HOUR_UTC, async () => {
        await forget(pool).catch((error: unknown) => {
          logger.error({ err: error }, "could not forget old screenings");
        });
      });
      onShutdown("nightly jobs", () => nightly.stop());

      const consumer = createKafkaConsumer({
        consumer: config.service,
        brokers: config.kafkaBrokers,
        topics: ["donation.events"],
        pool,
        registry: donationEvents,
        handler: notePayment,
        logger,
        onCrash: (error) => {
          throw error;
        },
      });
      onShutdown("kafka consumer", () => consumer.stop());
      const signals = createKafkaConsumer({
        consumer: `${config.service}-signals`,
        // The service has one dead-letter topic, and infra:up creates only that.
        deadLetterTopic: "dlq.risk-svc",
        brokers: config.kafkaBrokers,
        topics: ["registry.beneficiary.events", "payout.transfer.events"],
        pool,
        registry: riskEvents,
        handler: noteSignal,
        logger,
        onCrash: (error) => {
          throw error;
        },
      });
      onShutdown("signals consumer", () => signals.stop());
      await Promise.all([consumer.start(), signals.start()]);
      return buildApp({ version: config.version, logger, pool, authenticate });
    },
  });
}
