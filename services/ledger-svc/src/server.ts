import { fileURLToPath } from "node:url";
import { donationEvents } from "@uplifta/contracts";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { createKafkaConsumer, inboxMigrations } from "@uplifta/inbox";
import { createRelay, kafkaPublisher, outboxMigrations } from "@uplifta/outbox";
import { authenticatorFor, runService, serviceConfig, startDaily } from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { startAllocator } from "./allocations.ts";
import { buildApp } from "./app.ts";
import { LEDGER } from "./audit.ts";
import { CHART, openAccounts } from "./chart.ts";
import { bookDonation } from "./donations.ts";
import { openErApi, seededRates, snapshotRates, type FxRateProvider } from "./fx.ts";
import { createNightly } from "./nightly.ts";

export const migrationSets: readonly MigrationSet[] = [
  outboxMigrations,
  inboxMigrations,
  { name: "ledger_svc", dir: fileURLToPath(new URL("../migrations/", import.meta.url)) },
];

const NIGHTLY_HOUR_UTC = 1;

/** FX_PROVIDER: empty for the seeded rates only, or a provider to fetch daily rates from. */
export function fxProvider(name: string | undefined): FxRateProvider | undefined {
  if (name === undefined || name.trim() === "") return undefined;
  if (name === "open-er-api") return openErApi();
  throw new Error('FX_PROVIDER must be empty or "open-er-api"');
}

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "ledger-svc", port: 4002, separateOwner: true });
  const authenticate = authenticatorFor(config);
  const rates = fxProvider(process.env["FX_PROVIDER"]);
  await runService({
    ...config,
    telemetry,
    start: async ({ logger, onShutdown }) => {
      await migrate({ url: config.migrationUrl, sets: migrationSets });
      const pool = createPool({
        url: config.databaseUrl,
        applicationName: config.service,
        onIdleError: (error) => {
          logger.warn({ err: error }, "idle database connection lost");
        },
      });
      onShutdown("postgres", () => pool.end());
      await openAccounts(pool, CHART, LEDGER);
      await snapshotRates(pool, seededRates);

      const publisher = kafkaPublisher({ brokers: config.kafkaBrokers, clientId: config.service });
      onShutdown("kafka", () => publisher.close());
      const relay = createRelay({ pool, publisher, logger });
      relay.start();
      onShutdown("outbox relay", () => relay.stop());

      const consumer = createKafkaConsumer({
        consumer: config.service,
        brokers: config.kafkaBrokers,
        topics: ["donation.events"],
        pool,
        registry: donationEvents,
        handler: bookDonation,
        // A gift is never given up on. If the database is down, they wait.
        retry: { attempts: Infinity },
        logger,
        onCrash: (error) => {
          throw error;
        },
      });
      onShutdown("kafka consumer", () => consumer.stop());
      await consumer.start();

      const allocator = startAllocator(pool, logger);
      onShutdown("allocator", () => allocator.stop());

      const app = buildApp({ version: config.version, logger, pool, authenticate });
      const nightly = startDaily(
        NIGHTLY_HOUR_UTC,
        createNightly({ pool, logger, registry: app.metrics, rates }),
      );
      onShutdown("nightly jobs", () => nightly.stop());
      return app;
    },
  });
}
