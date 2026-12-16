import { fileURLToPath } from "node:url";
import { donationEvents } from "@uplifta/contracts";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { createKafkaConsumer, inboxMigrations } from "@uplifta/inbox";
import { authenticatorFor, runService, serviceConfig, serviceTokens } from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";
import { noteEmail, startMailer } from "./emails.ts";
import { httpReceipts } from "./receipts.ts";
import { smtp } from "./smtp.ts";

export const migrationSets: readonly MigrationSet[] = [
  inboxMigrations,
  { name: "notify_svc", dir: fileURLToPath(new URL("../migrations/", import.meta.url)) },
];

/** Outside production everything defaults to the local stack: Mailpit keeps every email. */
function settings(env: NodeJS.ProcessEnv) {
  const missing: string[] = [];
  const read = (name: string, local: string) => {
    const value = env[name]?.trim() ?? "";
    if (value === "" && env["NODE_ENV"] === "production") missing.push(name);
    return value === "" ? local : value;
  };
  const found = {
    smtpUrl: read("SMTP_URL", "smtp://127.0.0.1:11025"),
    from: read("EMAIL_FROM", "Uplifta <hello@uplifta.test>"),
    siteUrl: read("CONNECT_URL", "http://localhost:5171"),
    donationUrl: read("DONATION_SVC_URL", "http://127.0.0.1:4001"),
  };
  if (missing.length > 0) {
    throw new Error(`Missing environment for notify-svc: ${missing.join(", ")}`);
  }
  return found;
}

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "notify-svc", port: 4009 });
  const authenticate = authenticatorFor(config);
  const tokens = serviceTokens("notify-svc");
  const { smtpUrl, from, siteUrl, donationUrl } = settings(process.env);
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
      const mail = smtp({ url: smtpUrl, from });
      onShutdown("smtp", () => {
        mail.close();
      });
      const mailer = startMailer({
        pool,
        logger,
        siteUrl,
        send: mail.send,
        findReceipt: httpReceipts({
          baseUrl: donationUrl,
          token: () => tokens.for("donation-svc"),
        }),
      });
      onShutdown("mailer", () => mailer.stop());

      const consumer = createKafkaConsumer({
        consumer: config.service,
        brokers: config.kafkaBrokers,
        topics: ["donation.events"],
        pool,
        registry: donationEvents,
        handler: noteEmail,
        logger,
        onCrash: (error) => {
          throw error;
        },
      });
      onShutdown("kafka consumer", () => consumer.stop());
      await consumer.start();

      return buildApp({
        version: config.version,
        logger,
        pool,
        siteUrl,
        send: mail.send,
        authenticate,
      });
    },
  });
}
