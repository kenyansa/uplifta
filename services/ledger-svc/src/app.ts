import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { createApp, type App } from "@uplifta/service";
import { registerRoutes } from "./routes.ts";

export interface Dependencies {
  version: string;
  logger: Logger;
  pool: Pool;
}

export function buildApp({ version, logger, pool }: Dependencies): App {
  const app = createApp({
    service: "ledger-svc",
    version,
    logger,
    checks: { postgres: () => pool.query("SELECT 1") },
  });

  registerRoutes(app, pool);

  return app;
}
