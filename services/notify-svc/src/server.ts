import { fileURLToPath } from "node:url";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { createKafkaConsumer, inboxMigrations } from "@uplifta/inbox";
import { authenticatorFor, runService, serviceConfig, serviceTokens } from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { africasTalking } from "./africas-talking.ts";
import { buildApp } from "./app.ts";
import { sendNext, type Send } from "./emails.ts";
import { TOPICS, noteMessage, notifyEvents } from "./events.ts";
import { smsAsEmail } from "./local-sms.ts";
import { httpGrievances, httpPeople } from "./people.ts";
import { httpReceipts } from "./receipts.ts";
import { startSending } from "./sending.ts";
import { sendNextSms, type SendSms } from "./sms.ts";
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
    registryUrl: read("REGISTRY_SVC_URL", "http://127.0.0.1:4005"),
    vaultUrl: read("VAULT_SVC_URL", "http://127.0.0.1:4006"),
    /** A free hotline: a placeholder until there is one (§9.2 KYB-7). */
    helpNumber: read("BENEFICIARY_HELP_NUMBER", "0800 000 000"),
    /** Dialled to see payments and report a problem: Africa's Talking's sandbox gives one. */
    ussdCode: read("BENEFICIARY_USSD_CODE", "*384*0000#"),
    /** Africa's Talking's callbacks carry it (`npm run infra:up` makes one). */
    callbackSecret: env["BENEFICIARY_CALLBACK_SECRET"]?.trim() ?? "",
  };
  if (missing.length > 0) {
    throw new Error(`Missing environment for notify-svc: ${missing.join(", ")}`);
  }
  return found;
}

/** SMS_PROVIDER: empty for Mailpit, or "africastalking" for its sandbox. */
export function smsFrom(env: NodeJS.ProcessEnv, mail: Send): SendSms {
  const get = (name: string) => env[name]?.trim() ?? "";
  const provider = get("SMS_PROVIDER");
  if (provider === "" && env["NODE_ENV"] !== "production") return smsAsEmail(mail);
  if (provider !== "africastalking") {
    throw new Error('SMS_PROVIDER must be "africastalking", or empty on a developer\'s machine');
  }
  return africasTalking({
    username: get("AFRICASTALKING_USERNAME"),
    apiKey: get("AFRICASTALKING_API_KEY"),
    phone: get("SMS_SANDBOX_PHONE") || undefined,
  });
}

/** Each takes about a second: three calls to others. */
const SMS_AT_ONCE = 10;

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "notify-svc", port: 4009 });
  const authenticate = authenticatorFor(config);
  const tokens = serviceTokens("notify-svc");
  const {
    smtpUrl,
    from,
    siteUrl,
    donationUrl,
    registryUrl,
    vaultUrl,
    helpNumber,
    ussdCode,
    callbackSecret,
  } = settings(process.env);
  if (callbackSecret === "") {
    throw new Error("Missing BENEFICIARY_CALLBACK_SECRET (npm run infra:up fills in .env)");
  }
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
      const findReceipt = httpReceipts({
        baseUrl: donationUrl,
        token: () => tokens.for("donation-svc"),
      });
      const mailer = startSending(logger, () =>
        sendNext({ pool, logger, siteUrl, send: mail.send, findReceipt }),
      );
      onShutdown("mailer", () => mailer.stop());
      const send = smsFrom(process.env, mail.send);
      const people = httpPeople({
        registry: { baseUrl: registryUrl, token: () => tokens.for("registry-svc") },
        vault: { baseUrl: vaultUrl, token: () => tokens.for("vault-svc") },
      });
      const texter = startSending(
        logger,
        () => sendNextSms({ pool, logger, send, people, ussdCode }),
        { atOnce: SMS_AT_ONCE },
      );
      onShutdown("SMS", () => texter.stop());

      const consumer = createKafkaConsumer({
        consumer: config.service,
        brokers: config.kafkaBrokers,
        topics: TOPICS,
        pool,
        registry: notifyEvents,
        handler: noteMessage,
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
        channel: {
          grievances: httpGrievances({
            baseUrl: registryUrl,
            token: () => tokens.for("registry-svc"),
          }),
          send,
          secret: callbackSecret,
          helpNumber,
        },
      });
    },
  });
}
