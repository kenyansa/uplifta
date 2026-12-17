import { fileURLToPath } from "node:url";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { createRelay, kafkaPublisher, outboxMigrations } from "@uplifta/outbox";
import { simulatedAirtelCallback } from "@uplifta/rails";
import { authenticatorFor, runService, serviceConfig, startRounds } from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";

export const migrationSets: readonly MigrationSet[] = [
  outboxMigrations,
  { name: "rail_simulator", dir: fileURLToPath(new URL("../migrations/", import.meta.url)) },
];

const EVERY_MS = 100;
/** payout-svc, which receives the callbacks from PLAN 2.5 on. */
const CALLBACKS = "http://127.0.0.1:4004/rail-callbacks";

const setting = (name: string) => process.env[name]?.trim() ?? "";

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "rail-simulator", port: 4011 });
  const authenticate = authenticatorFor(config);
  const secret = setting("RAIL_SIMULATOR_SECRET");
  if (secret === "") {
    throw new Error("Missing RAIL_SIMULATOR_SECRET (npm run infra:up fills in .env)");
  }
  const callbacks = setting("RAIL_CALLBACK_BASE_URL") || CALLBACKS;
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
      const { app, simulator } = buildApp({
        version: config.version,
        logger,
        pool,
        authenticate,
        secret,
        callbackOrigin: new URL(callbacks).origin,
        airtelCallback: (rail) => simulatedAirtelCallback(rail, callbacks, secret),
      });
      const rounds = startRounds(EVERY_MS, async () => {
        await simulator.callBack().catch((error: unknown) => {
          logger.error({ err: error }, "could not look for callbacks to send");
        });
      });
      onShutdown("callbacks", () => rounds.stop());
      return app;
    },
  });
}
