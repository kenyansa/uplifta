import { fileURLToPath } from "node:url";
import { AuditRecordedV1, createRegistry } from "@uplifta/contracts";
import { createPool, migrate, type MigrationSet } from "@uplifta/db";
import { createKafkaConsumer, inboxMigrations } from "@uplifta/inbox";
import { authenticatorFor, runService, serviceConfig, startDaily } from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { fileAnchorStore, s3AnchorStore, type AnchorStore } from "./anchors.ts";
import { buildApp } from "./app.ts";
import { appendToChain } from "./chain.ts";
import { createNightly } from "./nightly.ts";

export const migrationSets: readonly MigrationSet[] = [
  inboxMigrations,
  { name: "audit_svc", dir: fileURLToPath(new URL("../migrations/", import.meta.url)) },
];

const NIGHTLY_HOUR_UTC = 2;

/**
 * AUDIT_ANCHOR_BUCKET with AUDIT_ANCHOR_PREFIX, or AUDIT_ANCHOR_DIR, or outside
 * production .data/audit-anchors in the repository.
 */
export function anchorsFrom(env: NodeJS.ProcessEnv): AnchorStore {
  const get = (name: string) => env[name]?.trim() ?? "";
  const bucket = get("AUDIT_ANCHOR_BUCKET");
  if (bucket !== "") {
    const prefix = get("AUDIT_ANCHOR_PREFIX");
    if (prefix === "") throw new Error("Missing environment for audit-svc: AUDIT_ANCHOR_PREFIX");
    return s3AnchorStore({ bucket, prefix });
  }
  const directory = get("AUDIT_ANCHOR_DIR");
  if (directory !== "") return fileAnchorStore(directory);
  if (env["NODE_ENV"] === "production") {
    throw new Error("Missing environment for audit-svc: AUDIT_ANCHOR_BUCKET or AUDIT_ANCHOR_DIR");
  }
  return fileAnchorStore(fileURLToPath(new URL("../../../.data/audit-anchors", import.meta.url)));
}

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "audit-svc", port: 4008, separateOwner: true });
  const authenticate = authenticatorFor(config);
  const anchors = anchorsFrom(process.env);
  await runService({
    ...config,
    telemetry,
    start: async ({ logger, onShutdown }) => {
      await migrate({ url: config.migrationUrl, sets: migrationSets });
      const pool = createPool({
        url: config.databaseUrl,
        applicationName: config.service,
        onIdleError: (error) => {
          logger.warn({ err: error }, "idle database connection lost");
        },
      });
      onShutdown("postgres", () => pool.end());

      const consumer = createKafkaConsumer({
        consumer: config.service,
        brokers: config.kafkaBrokers,
        topics: [AuditRecordedV1.topic],
        pool,
        registry: createRegistry([AuditRecordedV1]),
        handler: async (client, event) => {
          await appendToChain(client, event);
        },
        // An audit event is never given up on. If the database is down, they wait.
        retry: { attempts: Infinity },
        logger,
        onCrash: (error) => {
          throw error;
        },
      });
      onShutdown("kafka consumer", () => consumer.stop());
      await consumer.start();

      const app = buildApp({ version: config.version, logger, pool, anchors, authenticate });
      const nightly = startDaily(
        NIGHTLY_HOUR_UTC,
        createNightly({ pool, logger, registry: app.metrics, anchors }),
      );
      onShutdown("nightly jobs", () => nightly.stop());
      return app;
    },
  });
}
