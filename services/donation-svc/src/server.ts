import { fileURLToPath } from "node:url";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { createRelay, kafkaPublisher, outboxMigrations } from "@uplifta/outbox";
import { authenticatorFor, runService, serviceConfig, startDaily } from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";
import { checkDisputes, startJobs } from "./jobs.ts";
import { payPal } from "./paypal.ts";

export const migrationSets: readonly MigrationSet[] = [
  outboxMigrations,
  { name: "donation_svc", dir: fileURLToPath(new URL("../migrations/", import.meta.url)) },
];

const DISPUTES_HOUR_UTC = 4;

/** PayPal's settings. Errors name the variables, never their values. */
export function payPalFrom(env: NodeJS.ProcessEnv): ReturnType<typeof payPal> {
  const get = (name: string) => env[name]?.trim() ?? "";
  const missing = ["PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET"].filter((name) => get(name) === "");
  if (missing.length > 0) {
    throw new Error(
      `Missing environment for donation-svc: ${missing.join(", ")} (docs/sandboxes.md)`,
    );
  }
  const baseUrl = get("PAYPAL_BASE_URL");
  return payPal({
    clientId: get("PAYPAL_CLIENT_ID"),
    clientSecret: get("PAYPAL_CLIENT_SECRET"),
    webhookId: get("PAYPAL_WEBHOOK_ID") === "" ? undefined : get("PAYPAL_WEBHOOK_ID"),
    ...(baseUrl === "" ? {} : { baseUrl }),
  });
}

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "donation-svc", port: 4001 });
  const authenticate = authenticatorFor(config);
  const gateway = payPalFrom(process.env);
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

      const engine = { pool, gateway, logger };
      const jobs = startJobs(engine);
      onShutdown("payment jobs", () => jobs.stop());
      const disputes = startDaily(DISPUTES_HOUR_UTC, async () => {
        await checkDisputes(engine).catch((error: unknown) => {
          logger.error({ err: error }, "could not list disputes");
        });
      });
      onShutdown("dispute check", () => disputes.stop());
      return buildApp({ ...engine, version: config.version, authenticate });
    },
  });
}
