import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { createRelay, kafkaPublisher, outboxMigrations } from "@uplifta/outbox";
import { authenticatorFor, runService, serviceConfig, serviceTokens } from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";
import { httpAccountNames, httpIdRegistry, httpSimSwaps } from "./checks.ts";
import { checkWaiting } from "./duplicates.ts";
import { checkPhotos } from "./field-files.ts";
import { finishReceived } from "./sync.ts";
import { httpLedger } from "./ledger.ts";
import { openAccounts } from "./programmes.ts";
import { httpVault } from "./vault.ts";

export const migrationSets: readonly MigrationSet[] = [
  outboxMigrations,
  { name: "registry_svc", dir: fileURLToPath(new URL("../migrations/", import.meta.url)) },
];

const EVERY_MS = 5000;

const setting = (name: string, otherwise: string) => {
  const value = process.env[name]?.trim() ?? "";
  return value === "" ? otherwise : value;
};

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "registry-svc", port: 4005 });
  const authenticate = authenticatorFor(config);
  const tokens = serviceTokens(config.service);
  const ledger = httpLedger({
    baseUrl: setting("LEDGER_SVC_URL", "http://127.0.0.1:4002"),
    token: () => tokens.for("ledger-svc"),
  });
  const vault = httpVault({
    baseUrl: setting("VAULT_SVC_URL", "http://127.0.0.1:4006"),
    token: () => tokens.for("vault-svc"),
  });
  const simulator = {
    baseUrl: setting("RAIL_SIMULATOR_URL", "http://127.0.0.1:4011"),
    token: () => tokens.for("rail-simulator"),
  };
  const idRegistry = httpIdRegistry(simulator);
  const simSwaps = httpSimSwaps(simulator);
  const accountNames = httpAccountNames({
    baseUrl: setting("PAYOUT_SVC_URL", "http://127.0.0.1:4004"),
    token: () => tokens.for("payout-svc"),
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

      const stopping = new AbortController();
      const opening = (async () => {
        while (!stopping.signal.aborted) {
          await openAccounts(pool, ledger, logger).catch((error: unknown) => {
            logger.error({ err: error }, "could not look for programmes without accounts");
          });
          await checkWaiting({ pool, vault }, logger).catch((error: unknown) => {
            logger.error({ err: error }, "could not look for people without a duplicate check");
          });
          await finishReceived({ pool, vault, logger }).catch((error: unknown) => {
            logger.error({ err: error }, "could not finish records that came from phones");
          });
          await checkPhotos({ pool, vault, logger }).catch((error: unknown) => {
            logger.error({ err: error }, "could not compare new photos");
          });
          await sleep(EVERY_MS, undefined, { signal: stopping.signal }).catch(() => undefined);
        }
      })();
      onShutdown("ledger accounts, duplicate checks and records from phones", async () => {
        stopping.abort();
        await opening;
      });
      return buildApp({
        version: config.version,
        logger,
        pool,
        ledger,
        vault,
        idRegistry,
        accountNames,
        simSwaps,
        authenticate,
      });
    },
  });
}
