import { fileURLToPath } from "node:url";
import { createPool, migrate } from "@uplifta/db";
import { runService, serviceConfig } from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";

export const migrations = {
  name: "ledger_svc",
  dir: fileURLToPath(new URL("../migrations/", import.meta.url)),
};

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "ledger-svc", port: 4002, separateOwner: true });
  await runService({
    ...config,
    telemetry,
    start: async ({ logger, onShutdown }) => {
      await migrate({ url: config.migrationUrl, sets: [migrations] });
      const pool = createPool({
        url: config.databaseUrl,
        applicationName: config.service,
        onIdleError: (error) => {
          logger.warn({ err: error }, "idle database connection lost");
        },
      });
      onShutdown("postgres", () => pool.end());
      return buildApp({ version: config.version, logger, pool });
    },
  });
}
