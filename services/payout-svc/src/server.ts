import { fileURLToPath } from "node:url";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { isNegative, parse, type Money } from "@uplifta/money";
import { createRelay, kafkaPublisher, outboxMigrations } from "@uplifta/outbox";
import { authenticatorFor, runService, serviceConfig, serviceTokens } from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";
import { FUND_CURRENCY } from "./batches.ts";
import { httpLedger, httpRegistry, httpRisk } from "./peers.ts";
import { startRounds } from "./rounds.ts";
import { advanceAll } from "./steps.ts";

export const migrationSets: readonly MigrationSet[] = [
  outboxMigrations,
  { name: "payout_svc", dir: fileURLToPath(new URL("../migrations/", import.meta.url)) },
];

const EVERY_MS = 5000;

const setting = (name: string, otherwise: string) => {
  const value = process.env[name]?.trim() ?? "";
  return value === "" ? otherwise : value;
};

/** In whole or decimal dollars. The demo's Kenyan batch is worth more, its Malawian one less. */
export function secondApproverAbove(): Money {
  const name = "PAYOUT_SECOND_APPROVER_ABOVE_USD";
  const amount = parse(setting(name, "600"), FUND_CURRENCY);
  if (isNegative(amount)) throw new Error(`${name} must not be below zero`);
  return amount;
}

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "payout-svc", port: 4004 });
  const authenticate = authenticatorFor(config);
  const tokens = serviceTokens(config.service);
  const threshold = secondApproverAbove();
  const registry = httpRegistry({
    baseUrl: setting("REGISTRY_SVC_URL", "http://127.0.0.1:4005"),
    token: () => tokens.for("registry-svc"),
  });
  const ledger = httpLedger({
    baseUrl: setting("LEDGER_SVC_URL", "http://127.0.0.1:4002"),
    token: () => tokens.for("ledger-svc"),
  });
  const risk = httpRisk({
    baseUrl: setting("RISK_SVC_URL", "http://127.0.0.1:4003"),
    token: () => tokens.for("risk-svc"),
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
      const rounds = startRounds(EVERY_MS, async () => {
        await advanceAll({
          pool,
          registry,
          ledger,
          risk,
          logger,
          secondApproverAbove: threshold,
        }).catch((error: unknown) => {
          logger.error({ err: error }, "could not look for payout batches to advance");
        });
      });
      onShutdown("batch rounds", () => rounds.stop());
      return buildApp({
        version: config.version,
        logger,
        pool,
        registry,
        ledger,
        authenticate,
        wake: rounds.wake,
      });
    },
  });
}
