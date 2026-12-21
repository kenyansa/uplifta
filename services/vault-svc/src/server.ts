import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { createRelay, kafkaPublisher, outboxMigrations } from "@uplifta/outbox";
import { authenticatorFor, runService, serviceConfig, startDaily } from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";
import { vaultKeys, type Keys } from "./keys.ts";
import { indexPeople } from "./similar.ts";
import { rewrapFileKeys } from "./files.ts";
import { rewrapKeys } from "./tokens.ts";

export const migrationSets: readonly MigrationSet[] = [
  outboxMigrations,
  { name: "vault_svc", dir: fileURLToPath(new URL("../migrations/", import.meta.url)) },
];

const NIGHTLY_HOUR_UTC = 3;
/** Vault can be slow while the whole stack starts, and tomorrow may never come (§14.2). */
const UPKEEP_TRIES = 10;
const UPKEEP_WAIT_MS = 60_000;

/** Where Vault is and our token for it. Errors name the variables, never their values. */
export function keysFrom(env: NodeJS.ProcessEnv): Keys {
  const token = env["VAULT_TOKEN_VAULT_SVC"]?.trim() ?? "";
  const given = env["VAULT_ADDR"]?.trim() ?? "";
  const production = env["NODE_ENV"] === "production";
  if (token === "") {
    throw new Error("Missing environment: VAULT_TOKEN_VAULT_SVC (npm run infra:up fills in .env)");
  }
  if (given === "" && production) throw new Error("Missing environment: VAULT_ADDR");
  return vaultKeys({ address: given === "" ? "http://127.0.0.1:8200" : given, token });
}

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "vault-svc", port: 4006 });
  const authenticate = authenticatorFor(config);
  const keys = keysFrom(process.env);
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
      const { signal } = stopping;
      const nightly = startDaily(NIGHTLY_HOUR_UTC, async () => {
        for (let tries = 1; tries <= UPKEEP_TRIES && !signal.aborted; tries++) {
          try {
            await keys.renewToken();
            const done = await rewrapKeys({ pool, keys });
            if (done.count > 0) logger.info(done, "data keys wrapped with Vault's newest key");
            const files = await rewrapFileKeys({ pool, keys });
            if (files > 0)
              logger.info({ count: files }, "files' keys wrapped with Vault's newest key");
            const indexed = await indexPeople({ pool, keys });
            if (indexed > 0) logger.info({ count: indexed }, "people added to the index");
            return;
          } catch (error) {
            const level = tries < UPKEEP_TRIES ? "warn" : "error";
            logger[level](
              { err: error },
              "could not do the upkeep of Vault's token, data keys or the index",
            );
            await sleep(UPKEEP_WAIT_MS, undefined, { signal }).catch(() => undefined);
          }
        }
      });
      onShutdown("nightly jobs", () => {
        stopping.abort();
        return nightly.stop();
      });
      return buildApp({ version: config.version, logger, pool, keys, authenticate });
    },
  });
}
