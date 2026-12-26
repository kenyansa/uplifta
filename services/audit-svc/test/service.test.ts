// The real process, end to end: a change in another service's database goes
// through its outbox and Kafka into the chain, and tampering is reported.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { recordAudit } from "@uplifta/audit-client";
import { createTestAuth } from "@uplifta/auth/testing";
import { createPool, migrate, withTransaction } from "@uplifta/db";
import { createRelay, kafkaPublisher, outboxMigrations } from "@uplifta/outbox";
import { createOwnedTestDatabase, createTestDatabase, createTopics } from "@uplifta/test-utils";
import { expect, inject, it } from "vitest";

interface Verification {
  status: string;
  checked_rows: string;
  first_break: { seq: string; reason: string } | null;
}

it("chains what another service recorded, and names the row someone edits", async () => {
  const brokers = inject("kafkaBrokers");
  await createTopics(brokers, ["audit.events", "dlq.audit-svc"]);
  const { url, ownerUrl } = await createOwnedTestDatabase(inject("pgUrl"), "audit_svc");
  const anchorDir = await mkdtemp(join(tmpdir(), "audit-anchors-"));

  const producerUrl = await createTestDatabase(inject("pgUrl"), "producer");
  await migrate({ url: producerUrl, sets: [outboxMigrations] });
  const producer = createPool({ url: producerUrl, applicationName: "producer" });
  const publisher = kafkaPublisher({ brokers, clientId: "producer" });
  const owner = createPool({ url: ownerUrl, applicationName: "tamperer" });

  const auth = await createTestAuth();

  const run = () =>
    spawn(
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
          AUDIT_ANCHOR_DIR: anchorDir,
          // Nothing listens here: telemetry must not be needed to run.
          OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  const ready = (child: ReturnType<typeof run>) =>
    new Promise<string>((resolve, reject) => {
      let output = "";
      const read = (chunk: Buffer) => {
        output += chunk.toString();
        const found = /"url":"(http:[^"]+)"/.exec(output)?.[1];
        if (found !== undefined) resolve(found);
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.once("exit", () => {
        reject(new Error(`the service stopped early:\n${output}`));
      });
    });
  const stop = async (child: ReturnType<typeof run>) => {
    child.kill("SIGTERM");
    const [code] = (await once(child, "exit")) as [number | null];
    return code;
  };
  const verify = async (address: string) => {
    const token = await auth.userContext({ roles: ["auditor"] }, "audit-svc");
    const headers = { authorization: `Bearer ${token}` };
    return (await (await fetch(`${address}/audit/verify`, { headers })).json()) as Verification;
  };

  let service = run();
  try {
    let address = await ready(service);
    for (const id of ["batch-1", "batch-2", "batch-3"]) {
      await withTransaction(producer, (client) =>
        recordAudit(client, {
          producer: "payout-svc",
          actor: { type: "user", id: "approver-1" },
          action: "payout_batch.approved",
          target: { type: "payout_batch", id },
          before: { status: "draft" },
          after: { status: "approved" },
        }),
      );
    }
    await createRelay({ pool: producer, publisher }).runOnce();
    await expect
      .poll(async () => (await verify(address)).checked_rows, { timeout: 30_000 })
      .toBe("3");
    expect(await verify(address)).toMatchObject({ status: "intact", first_break: null });

    // It verifies and anchors at start, so a restart anchors the three rows.
    expect(await stop(service)).toBe(0);
    service = run();
    address = await ready(service);
    await expect.poll(() => readdir(anchorDir), { timeout: 30_000 }).toHaveLength(1);

    await owner.query(`
      ALTER TABLE audit_events DISABLE TRIGGER append_only;
      UPDATE audit_events SET actor_id = 'somebody-else' WHERE seq = 2;
      ALTER TABLE audit_events ENABLE TRIGGER append_only;`);
    expect(await verify(address)).toMatchObject({
      status: "broken",
      first_break: { seq: "2", reason: "row_changed" },
    });
    expect(await stop(service)).toBe(0);
  } finally {
    service.kill("SIGKILL");
    await owner.end();
    await producer.end();
    await publisher.close();
    await rm(anchorDir, { recursive: true, force: true });
  }
  // The real process starts and stops twice, about 40 seconds on a slow machine.
}, 150_000);
