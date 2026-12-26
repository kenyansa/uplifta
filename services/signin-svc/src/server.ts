import { fileURLToPath } from "node:url";
import { createDonorTokens } from "@uplifta/auth";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { createRelay, kafkaPublisher, outboxMigrations } from "@uplifta/outbox";
import {
  authenticatorFor,
  runService,
  sealerFrom,
  serviceConfig,
  servicePrivateKey,
  serviceTokens,
  startDaily,
} from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";
import { prune } from "./sign-in.ts";

export const migrationSets: readonly MigrationSet[] = [
  outboxMigrations,
  { name: "signin_svc", dir: fileURLToPath(new URL("../migrations/", import.meta.url)) },
];

const NIGHTLY_HOUR_UTC = 3;

/** An address from the environment, or the local one outside production. */
export function urlFrom(env: NodeJS.ProcessEnv, name: string, local: string): string {
  const value = env[name]?.trim() ?? "";
  if (value === "" && env["NODE_ENV"] === "production") {
    throw new Error(`Missing environment for signin-svc: ${name}`);
  }
  return value === "" ? local : value;
}

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "signin-svc", port: 4012 });
  const authenticate = authenticatorFor(config);
  const tokens = createDonorTokens({ privateKey: servicePrivateKey("signin-svc") });
  const calls = serviceTokens("signin-svc");
  const sealer = sealerFrom("SIGNIN_SEALING_KEY", "donor-email");
  const siteUrl = urlFrom(process.env, "CONNECT_URL", "http://localhost:5171");
  const notifyUrl = urlFrom(process.env, "NOTIFY_SVC_URL", "http://127.0.0.1:4009");

  const deliver = async (email: string, link: string) => {
    const response = await fetch(`${notifyUrl}/emails/sign-in`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await calls.for("notify-svc")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ email, link }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`notify-svc answered HTTP ${String(response.status)}`);
  };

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
        await prune(pool).catch((error: unknown) => {
          logger.error({ err: error }, "could not prune sign-ins");
        });
      });
      onShutdown("nightly jobs", () => nightly.stop());
      return buildApp({
        version: config.version,
        logger,
        pool,
        sealer,
        siteUrl,
        deliver,
        authenticate,
        tokens,
      });
    },
  });
}
