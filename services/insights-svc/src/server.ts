import { fileURLToPath } from "node:url";
import { createPool, migrate } from "@uplifta/db";
import { authenticatorFor, runService, serviceConfig } from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";

export const migrations = {
  name: "insights_svc",
  dir: fileURLToPath(new URL("../migrations/", import.meta.url)),
};

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "insights-svc", port: 4010 });
  const authenticate = authenticatorFor(config);
  await runService({
    ...config,
    telemetry,
    start: async ({ logger, onShutdown }) => {
      await migrate({ url: config.databaseUrl, sets: [migrations] });
      const pool = createPool({
        url: config.databaseUrl,
        applicationName: config.service,
        onIdleError: (error) => {
          logger.warn({ err: error }, "idle database connection lost");
        },
      });
      onShutdown("postgres", () => pool.end());
      return buildApp({ version: config.version, logger, pool, authenticate });
    },
  });
}
