// The website as donors get it: the built pages with their security policy, in
// front of the real gateway and services. Only PayPal and Safaricom are
// stand-ins, so this runs without keys.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { SERVICE_NAMES, type ServiceName } from "@uplifta/auth";
import { createTestAuth } from "@uplifta/auth/testing";
import {
  createOwnedTestDatabase,
  createTestDatabase,
  createTopics,
  startMailpit,
} from "@uplifta/test-utils";
import { build, preview } from "vite";
import {
  startFakeDaraja,
  type FakeDaraja,
} from "../../../services/donation-svc/test/fake-daraja.ts";
import {
  startFakePayPal,
  type FakePayPal,
} from "../../../services/donation-svc/test/fake-paypal.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

function run(service: ServiceName, env: Record<string, string>) {
  const main = new URL(`../../../services/${service}/src/main.ts`, import.meta.url);
  const child = spawn(process.execPath, ["--conditions=@uplifta/source", fileURLToPath(main)], {
    env: { PATH: process.env["PATH"], OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = { text: "" };
  const ready = new Promise<void>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      log.text += chunk.toString();
      if (log.text.includes('"url":"http:')) resolve();
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", () => {
      reject(new Error(`${service} stopped early:\n${log.text}`));
    });
  });
  // A failed start is reported by whoever waits for it.
  ready.catch(() => undefined);
  return { ready, log, stop: () => child.kill("SIGKILL") };
}

export interface Stack {
  site: string;
  gateway: string;
  paypal: FakePayPal;
  safaricom: FakeDaraja;
  emailsTo(address: string): Promise<{ subject: string; text: string }[]>;
  logs(): string;
  close(): Promise<void>;
}

export async function startStack(at: {
  pgUrl: string;
  redisUrl: string;
  brokers: string[];
}): Promise<Stack> {
  const { pgUrl, redisUrl, brokers } = at;
  const used: ServiceName[] = [
    "api-gateway",
    "donation-svc",
    "ledger-svc",
    "signin-svc",
    "notify-svc",
    "risk-svc",
  ];
  const [auth, paypal, safaricom, mailpit] = await Promise.all([
    createTestAuth(),
    startFakePayPal(),
    startFakeDaraja(),
    startMailpit(),
    createTopics(brokers, [
      "donation.events",
      "ledger.events",
      "audit.events",
      "dlq.ledger-svc",
      "dlq.notify-svc",
      "risk.decisions",
      "dlq.risk-svc",
    ]),
  ]);
  const ports = new Map<ServiceName, number>();
  for (const name of used) ports.set(name, await freePort());
  const urlOf = (name: ServiceName) => `http://127.0.0.1:${String(ports.get(name) ?? 1)}`;
  const sitePort = await freePort();
  const site = `http://localhost:${String(sitePort)}`;
  const ledgerDb = await createOwnedTestDatabase(pgUrl, "ledger_svc");

  const own: Partial<Record<ServiceName, Record<string, string>>> = {
    "api-gateway": { AUTH_ISSUER: auth.issuer, CORS_ORIGINS: site, REDIS_URL: redisUrl },
    "ledger-svc": { DATABASE_URL: ledgerDb.url, DATABASE_OWNER_URL: ledgerDb.ownerUrl },
    "signin-svc": { SIGNIN_SEALING_KEY: "s".repeat(32) },
    "notify-svc": { SMTP_URL: mailpit.smtpUrl },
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
  };
  const addresses = Object.fromEntries(
    SERVICE_NAMES.map((name) => [`${name.replaceAll("-", "_").toUpperCase()}_URL`, urlOf(name)]),
  );
  const services = new Map<ServiceName, ReturnType<typeof run>>();
  for (const name of used) {
    const key = `SERVICE_PRIVATE_KEY_${name.replaceAll("-", "_").toUpperCase()}`;
    services.set(
      name,
      run(name, {
        ...addresses,
        PORT: String(ports.get(name)),
        DATABASE_URL: name === "ledger-svc" ? "" : await createTestDatabase(pgUrl, name),
        KAFKA_BROKERS: brokers.join(","),
        SERVICE_PUBLIC_KEYS: auth.publicKeys,
        [key]: auth.privateKeyOf(name),
        CONNECT_URL: site,
        ...own[name],
      }),
    );
  }
  const stopServices = () => {
    for (const { stop } of services.values()) stop();
  };
  try {
    await Promise.all([...services.values()].map(({ ready }) => ready));
  } catch (error) {
    stopServices();
    throw error;
  }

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
      proxy: { "/api": { target: urlOf("api-gateway") } },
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
    gateway: urlOf("api-gateway"),
    paypal,
    safaricom,
    emailsTo,
    logs: () => [...services.values()].map(({ log }) => log.text).join("\n"),
    close: async () => {
      await server.close();
      stopServices();
      paypal.close();
      safaricom.close();
      await mailpit.stop();
    },
  };
}
