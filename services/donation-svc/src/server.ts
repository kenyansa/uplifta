import { timed } from "./metrics.ts";
import { fileURLToPath } from "node:url";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { createRelay, kafkaPublisher, outboxMigrations } from "@uplifta/outbox";
import {
  authenticatorFor,
  runService,
  sealerFrom,
  serviceConfig,
  serviceTokens,
  startDaily,
} from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";
import { daraja } from "./daraja.ts";
import type { PaymentGateway } from "./gateway.ts";
import { httpLedger } from "./ledger.ts";
import { checkDisputes, startJobs } from "./jobs.ts";
import { payPal } from "./paypal.ts";
import { httpRisk } from "./risk.ts";

export const migrationSets: readonly MigrationSet[] = [
  outboxMigrations,
  { name: "donation_svc", dir: fileURLToPath(new URL("../migrations/", import.meta.url)) },
];

const DISPUTES_HOUR_UTC = 4;

/** Reads settings. Errors name the variables, never their values. */
function reader(env: NodeJS.ProcessEnv, required: readonly string[]): (name: string) => string {
  const get = (name: string) => env[name]?.trim() ?? "";
  const missing = required.filter((name) => get(name) === "");
  if (missing.length > 0) {
    throw new Error(
      `Missing environment for donation-svc: ${missing.join(", ")} (docs/sandboxes.md)`,
    );
  }
  return get;
}

export function payPalFrom(env: NodeJS.ProcessEnv): PaymentGateway {
  const get = reader(env, ["PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET"]);
  const baseUrl = get("PAYPAL_BASE_URL");
  return payPal({
    clientId: get("PAYPAL_CLIENT_ID"),
    clientSecret: get("PAYPAL_CLIENT_SECRET"),
    webhookId: get("PAYPAL_WEBHOOK_ID") === "" ? undefined : get("PAYPAL_WEBHOOK_ID"),
    ...(baseUrl === "" ? {} : { baseUrl }),
  });
}

export function darajaFrom(env: NodeJS.ProcessEnv): PaymentGateway {
  const get = reader(env, [
    "DARAJA_CONSUMER_KEY",
    "DARAJA_CONSUMER_SECRET",
    "DARAJA_SHORTCODE",
    "DARAJA_PASSKEY",
  ]);
  const baseUrl = get("DARAJA_BASE_URL");
  const [name, password] = [get("DARAJA_INITIATOR_NAME"), get("DARAJA_INITIATOR_PASSWORD")];
  return daraja({
    // Only refunds need these.
    initiator: name === "" || password === "" ? undefined : { name, password },
    consumerKey: get("DARAJA_CONSUMER_KEY"),
    consumerSecret: get("DARAJA_CONSUMER_SECRET"),
    shortcode: get("DARAJA_SHORTCODE"),
    passkey: get("DARAJA_PASSKEY"),
    callbackBaseUrl:
      get("PUBLIC_CALLBACK_BASE_URL") === "" ? undefined : get("PUBLIC_CALLBACK_BASE_URL"),
    ...(baseUrl === "" ? {} : { baseUrl }),
  });
}

/** Two days, unless REFUND_WINDOW_HOURS says otherwise (ADR-0007). */
export function refundWindowFrom(env: NodeJS.ProcessEnv): number {
  const text = env["REFUND_WINDOW_HOURS"]?.trim() ?? "";
  if (text === "") return 48;
  if (!/^\d{1,4}$/.test(text)) {
    throw new Error("REFUND_WINDOW_HOURS must be a whole number of hours");
  }
  return Number(text);
}

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "donation-svc", port: 4001 });
  const authenticate = authenticatorFor(config);
  const gateways = timed({ paypal: payPalFrom(process.env), daraja: darajaFrom(process.env) });
  const refundWindowHours = refundWindowFrom(process.env);
  const sealer = sealerFrom("DONATION_SEALING_KEY", "receipt-email");
  const fingerprints = sealerFrom("DONATION_SEALING_KEY", "fingerprint");
  const payPalClientId = process.env["PAYPAL_CLIENT_ID"]?.trim() ?? "";
  const tokens = serviceTokens("donation-svc");
  const urlOf = (variable: string, local: string) => {
    const url = process.env[variable]?.trim() ?? "";
    return url === "" ? local : url;
  };
  const ledger = httpLedger({
    baseUrl: urlOf("LEDGER_SVC_URL", "http://127.0.0.1:4002"),
    token: () => tokens.for("ledger-svc"),
  });
  const risk = httpRisk({
    baseUrl: urlOf("RISK_SVC_URL", "http://127.0.0.1:4003"),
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

      const engine = {
        pool,
        gateways,
        logger,
        ledger,
        sealer,
        risk,
        fingerprints,
        refundWindowHours,
      };
      const jobs = startJobs(engine);
      onShutdown("payment jobs", () => jobs.stop());
      const disputes = startDaily(DISPUTES_HOUR_UTC, async () => {
        await checkDisputes(engine).catch((error: unknown) => {
          logger.error({ err: error }, "could not list disputes");
        });
      });
      onShutdown("dispute check", () => disputes.stop());
      return buildApp({ ...engine, payPalClientId, version: config.version, authenticate });
    },
  });
}
