// The real process: it migrates, seeds, serves, publishes and shuts down.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createTestAuth } from "@uplifta/auth/testing";
import { events, uuidV7 } from "@uplifta/contracts";
import { createOwnedTestDatabase, createTopics, readTopic } from "@uplifta/test-utils";
import { expect, inject, it } from "vitest";
import { wire } from "./helpers.ts";

it("books a posting over HTTP, sends its event to Kafka, and stops cleanly", async () => {
  const brokers = inject("kafkaBrokers");
  await createTopics(brokers, [
    "ledger.entries",
    "audit.events",
    "donation.events",
    "dlq.ledger-svc",
  ]);
  const { url, ownerUrl } = await createOwnedTestDatabase(inject("pgUrl"), "ledger_svc");
  const auth = await createTestAuth();
  const service = spawn(
    process.execPath,
    ["--conditions=@uplifta/source", fileURLToPath(new URL("../src/main.ts", import.meta.url))],
    {
      env: {
        PATH: process.env["PATH"],
        PORT: "0",
        DATABASE_URL: url,
        DATABASE_OWNER_URL: ownerUrl,
        SERVICE_PUBLIC_KEYS: auth.publicKeys,
        KAFKA_BROKERS: brokers.join(","),
        // Nothing listens here: telemetry must not be needed to run.
        OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  try {
    let output = "";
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

    const sourceId = uuidV7();
    const response = await fetch(`${address}/postings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${await auth.serviceToken("recon-svc", "ledger-svc")}`,
      },
      body: JSON.stringify({
        source_type: "donation",
        source_id: sourceId,
        posting_kind: "received",
        lines: [
          { account: "gateway_receivable:JPY", side: "debit", amount: wire(1000, "JPY") },
          { account: "unallocated_donations:JPY", side: "credit", amount: wire(1000, "JPY") },
        ],
      }),
    });
    expect(response.status).toBe(201);
    const { entry_id } = (await response.json()) as { entry_id: string };

    const [message] = await readTopic(brokers, "ledger.entries", { expected: 1 });
    expect(message?.key).toBe(entry_id);
    expect(events.parse(JSON.parse(message?.value ?? ""))).toMatchObject({
      type: "ledger.entry.posted",
      payload: { entry_id, source_id: sourceId },
    });

    const metrics = await (await fetch(`${address}/metrics`)).text();
    expect(metrics).toMatch(/ledger_balance_check_problems\{kind="balance_mismatch"[^}]*\} 0/);

    service.kill("SIGTERM");
    const [code] = (await once(service, "exit")) as [number | null];
    expect(code, output).toBe(0);
  } finally {
    service.kill("SIGKILL");
  }
});
