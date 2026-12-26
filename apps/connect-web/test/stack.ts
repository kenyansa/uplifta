// The website as donors get it: the built pages with their security policy, in
// front of the real gateway and services. Only PayPal and Safaricom are
// stand-ins, so this runs without keys.
import { fileURLToPath } from "node:url";
import { SERVICE_NAMES, type ServiceName } from "@uplifta/auth";
import { createTestAuth } from "@uplifta/auth/testing";
import { ALL_TOPICS } from "@uplifta/contracts";
import {
  createTopics,
  freePort,
  startMailpit,
  startRedpanda,
  startServices,
} from "@uplifta/test-utils";
import { build, preview } from "vite";
import { secureKafka } from "../../../scripts/lib/broker-access.ts";
import {
  startFakeDaraja,
  type FakeDaraja,
} from "../../../services/donation-svc/test/fake-daraja.ts";
import {
  startFakePayPal,
  type FakePayPal,
} from "../../../services/donation-svc/test/fake-paypal.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

export interface Stack {
  site: string;
  gateway: string;
  paypal: FakePayPal;
  safaricom: FakeDaraja;
  emailsTo(address: string): Promise<{ subject: string; text: string }[]>;
  logs(): string;
  close(): Promise<void>;
}

export async function startStack(at: { pgUrl: string; redisUrl: string }): Promise<Stack> {
  const { pgUrl, redisUrl } = at;
  const used: ServiceName[] = [
    "api-gateway",
    "donation-svc",
    "ledger-svc",
    "signin-svc",
    "notify-svc",
    "risk-svc",
    "insights-svc",
  ];
  const [auth, paypal, safaricom, mailpit, kafka] = await Promise.all([
    createTestAuth(),
    startFakePayPal(),
    startFakeDaraja(),
    startMailpit(),
    startRedpanda(),
  ]);
  // As the stack has it: everyone signs in, and writes only their own topics (ADR-0016).
  const passwordOf = (user: string) => `${user}-for-tests`;
  await createTopics(kafka.brokers, [...ALL_TOPICS]);
  await secureKafka(kafka.rpk, { admin: passwordOf("admin"), of: passwordOf });
  const sitePort = await freePort();
  const site = `http://localhost:${String(sitePort)}`;
  const services = await startServices({
    pgUrl,
    brokers: kafka.brokers,
    names: used,
    all: SERVICE_NAMES,
    kafkaPasswordOf: passwordOf,
    keys: auth,
    env: () => ({
      "api-gateway": { AUTH_ISSUER: auth.issuer, CORS_ORIGINS: site, REDIS_URL: redisUrl },
      "signin-svc": { SIGNIN_SEALING_KEY: "s".repeat(32), CONNECT_URL: site },
      "notify-svc": {
        SMTP_URL: mailpit.smtpUrl,
        CONNECT_URL: site,
        BENEFICIARY_CALLBACK_SECRET: "b".repeat(32),
      },
      "donation-svc": {
        DONATION_SEALING_KEY: "d".repeat(32),
        PAYPAL_CLIENT_ID: "test-client",
        PAYPAL_CLIENT_SECRET: "x",
        PAYPAL_BASE_URL: paypal.baseUrl,
        DARAJA_CONSUMER_KEY: "key",
        DARAJA_CONSUMER_SECRET: "x",
        DARAJA_SHORTCODE: "174379",
        DARAJA_PASSKEY: "p",
        DARAJA_BASE_URL: safaricom.baseUrl,
        PUBLIC_CALLBACK_BASE_URL: "https://uplifta.example",
      },
    }),
  });

  const outDir = fileURLToPath(new URL("../build/test", import.meta.url));
  await build({ root, logLevel: "warn", mode: "production", build: { outDir, emptyOutDir: true } });
  const server = await preview({
    root,
    logLevel: "warn",
    build: { outDir },
    preview: {
      port: sitePort,
      host: "localhost",
      open: false,
      proxy: { "/api": { target: services.urlOf("api-gateway") } },
    },
  });

  /** The links or texts of the emails that came to an address, newest first. */
  async function emailsTo(address: string): Promise<{ subject: string; text: string }[]> {
    const query = encodeURIComponent(`to:"${address}"`);
    const found = await fetch(`${mailpit.apiUrl}/api/v1/search?query=${query}`);
    const { messages } = (await found.json()) as { messages: { ID: string }[] };
    return Promise.all(
      messages.map(async ({ ID }) => {
        const response = await fetch(`${mailpit.apiUrl}/api/v1/message/${ID}`);
        const { Subject, Text } = (await response.json()) as { Subject: string; Text: string };
        return { subject: Subject, text: Text };
      }),
    );
  }

  return {
    site,
    gateway: services.urlOf("api-gateway"),
    paypal,
    safaricom,
    emailsTo,
    logs: services.logs,
    close: async () => {
      await server.close();
      services.stop();
      paypal.close();
      safaricom.close();
      await Promise.all([mailpit.stop(), kafka.stop()]);
    },
  };
}
