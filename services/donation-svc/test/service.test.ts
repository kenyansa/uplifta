// The real process: a gift paid without any webhook reaches Kafka.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createTestAuth } from "@uplifta/auth/testing";
import { events } from "@uplifta/contracts";
import { createTestDatabase, createTopics, readTopic } from "@uplifta/test-utils";
import { expect, inject, it } from "vitest";
import { startFakePayPal } from "./fake-paypal.ts";
import type { DonationBody } from "./helpers.ts";

it("settles a gift by asking PayPal, announces it on Kafka, and stops cleanly", async () => {
  const brokers = inject("kafkaBrokers");
  await createTopics(brokers, ["donation.events", "audit.events"]);
  const auth = await createTestAuth();
  const paypal = await startFakePayPal();
  const service = spawn(
    process.execPath,
    ["--conditions=@uplifta/source", fileURLToPath(new URL("../src/main.ts", import.meta.url))],
    {
      env: {
        PATH: process.env["PATH"],
        PORT: "0",
        DATABASE_URL: await createTestDatabase(inject("pgUrl"), "donation_svc"),
        SERVICE_PUBLIC_KEYS: auth.publicKeys,
        SERVICE_PRIVATE_KEY_DONATION_SVC: auth.privateKeyOf("donation-svc"),
        KAFKA_BROKERS: brokers.join(","),
        DONATION_SEALING_KEY: "k".repeat(32),
        PAYPAL_CLIENT_ID: "id",
        PAYPAL_CLIENT_SECRET: "x",
        PAYPAL_BASE_URL: paypal.baseUrl,
        DARAJA_CONSUMER_KEY: "key",
        DARAJA_CONSUMER_SECRET: "x",
        DARAJA_SHORTCODE: "174379",
        DARAJA_PASSKEY: "p",
        DARAJA_BASE_URL: "http://127.0.0.1:1",
        // Nothing listens here: telemetry must not be needed to run.
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  try {
    const address = await new Promise<string>((resolve, reject) => {
      const read = (chunk: Buffer) => {
        output += chunk.toString();
        const found = /"url":"(http:[^"]+)"/.exec(output)?.[1];
        if (found !== undefined) resolve(found);
      };
      service.stdout.on("data", read);
      service.stderr.on("data", read);
      service.once("exit", () => {
        reject(new Error(`the service stopped early:\n${output}`));
      });
    });
    const headers = {
      authorization: `Bearer ${await auth.serviceToken("api-gateway", "donation-svc")}`,
      "idempotency-key": randomUUID(),
    };
    const given = await fetch(`${address}/donations`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ amount: { amount_minor: "1200", currency: "GBP" } }),
    });
    expect(given.status, output).toBe(201);
    const { donation_id } = (await given.json()) as DonationBody;
    paypal.enterCard(donation_id);
    await fetch(`${address}/donations/${donation_id}/confirm`, { method: "POST", headers });

    const [message] = await readTopic(brokers, "donation.events", { expected: 1 });
    expect(message?.key).toBe(donation_id);
    expect(events.parse(JSON.parse(message?.value ?? ""))).toMatchObject({
      type: "donation.succeeded",
      version: 3,
      payload: { donation_id, gateway: "paypal" },
    });

    service.kill("SIGTERM");
    const [code] = (await once(service, "exit")) as [number | null];
    expect(code, output).toBe(0);
  } finally {
    service.kill("SIGKILL");
    paypal.close();
  }
});
