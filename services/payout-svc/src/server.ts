import { fileURLToPath } from "node:url";
import type { Rail } from "@uplifta/contracts";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { isNegative, parse, type Money } from "@uplifta/money";
import { createRelay, kafkaPublisher, outboxMigrations } from "@uplifta/outbox";
import {
  authenticatorFor,
  runService,
  serviceConfig,
  serviceTokens,
  startRounds,
} from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";
import { FUND_CURRENCY } from "./batches.ts";
import { startCommandQueue } from "./commands.ts";
import { bookRound } from "./booking.ts";
import { createWorker, dispatchRound, inHand } from "./dispatch.ts";
import { createPace } from "./pace.ts";
import { httpLedger, httpRegistry, httpRisk, httpVault } from "./peers.ts";
import { railsFrom } from "./rails.ts";
import { advanceAll } from "./steps.ts";

export const migrationSets: readonly MigrationSet[] = [
  outboxMigrations,
  {
    name: "payout_svc",
    dir: fileURLToPath(new URL("../migrations/", import.meta.url)),
  },
];

const EVERY_MS = 5000;
/** Kill switches and new work take effect within this. */
const DISPATCH_EVERY_MS = 500;
const BOOK_EVERY_MS = 1000;

const setting = (name: string, otherwise: string) => {
  const value = process.env[name]?.trim() ?? "";
  return value === "" ? otherwise : value;
};

const secret = (name: string) => {
  const value = setting(name, "");
  if (value === "") throw new Error(`Missing ${name} (npm run infra:up fills in .env)`);
  return value;
};
/** A local service's address, with its password from .env, unless one is given. */
const address = (name: string, passwordName: string, local: (password: string) => string) =>
  setting(name, "") || local(encodeURIComponent(secret(passwordName)));

/** How long a rail is asked about a payment before a person has to look. */
function reviewAfterMs(): number {
  const minutes = Number(setting("PAYOUT_REVIEW_AFTER_MINUTES", "360"));
  if (!Number.isInteger(minutes) || minutes < 1) {
    throw new Error("PAYOUT_REVIEW_AFTER_MINUTES must be a whole number of minutes");
  }
  return minutes * 60_000;
}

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
  const vault = httpVault({
    baseUrl: setting("VAULT_SVC_URL", "http://127.0.0.1:4006"),
    token: () => tokens.for("vault-svc"),
  });
  const rails = railsFrom(process.env);
  const rabbitUrl = address(
    "RABBITMQ_URL",
    "RABBITMQ_PASSWORD_PAYOUT_SVC",
    (password) => `amqp://payout-svc:${password}@127.0.0.1:5672`,
  );
  const redisUrl = address(
    "REDIS_URL",
    "REDIS_PASSWORD",
    (password) => `redis://:${password}@127.0.0.1:16379`,
  );
  const reviewAfter = reviewAfterMs();
  const callbackWithinS = (rail: Rail) => rails.get(rail)?.limits().callbackWithinS ?? null;
  await runService({
    ...config,
    telemetry,
    start: async ({ logger, onShutdown }) => {
      await migrate({ url: config.databaseUrl, sets: migrationSets });
      const pool = createPool({
        url: config.databaseUrl,
        applicationName: config.service,
        // Payments under way, callbacks and people, all at once.
        max: 30,
        onIdleError: (error) => {
          logger.warn({ err: error }, "idle database connection lost");
        },
      });
      onShutdown("postgres", () => pool.end());
      const publisher = kafkaPublisher({
        ...config.kafka,
        clientId: config.service,
      });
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
      const pace = createPace(redisUrl, logger);
      onShutdown("redis", () => {
        pace.close();
      });
      const commands = startCommandQueue({
        url: rabbitUrl,
        logger,
        rails: new Map([...rails].map(([name, rail]) => [name, inHand(rail)])),
        handle: createWorker({
          pool,
          logger,
          rails,
          registry,
          vault,
          pace,
          reviewAfterMs: reviewAfter,
        }),
      });
      onShutdown("rabbitmq", () => commands.close());
      const dispatching = startRounds(DISPATCH_EVERY_MS, async () => {
        await dispatchRound({ pool, logger, commands, callbackWithinS }).catch((error: unknown) => {
          logger.error({ err: error }, "could not look for payments to send");
        });
      });
      onShutdown("dispatch rounds", () => dispatching.stop());
      const booking = startRounds(BOOK_EVERY_MS, async () => {
        await bookRound({ pool, logger, ledger }).catch((error: unknown) => {
          logger.error({ err: error }, "could not look for payments to book");
        });
      });
      onShutdown("booking rounds", () => booking.stop());
      return buildApp({
        version: config.version,
        logger,
        pool,
        registry,
        ledger,
        authenticate,
        rails,
        checks: { rabbitmq: () => commands.ping(), redis: () => pace.ping() },
        wake: () => {
          rounds.wake();
          dispatching.wake();
        },
      });
    },
  });
}
