import type { Authenticate } from "@uplifta/auth";
import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { createApp, type App } from "@uplifta/service";

export interface Dependencies {
  version: string;
  logger: Logger;
  pool: Pool;
  authenticate: Authenticate;
}

export function buildApp({ version, logger, pool, authenticate }: Dependencies): App {
  const app = createApp({
    service: "insights-svc",
    version,
    logger,
    authenticate,
    checks: { postgres: () => pool.query("SELECT 1") },
  });

  // Routes go here. Each declares its schemas and who may call it: `config: { access }`.

  return app;
}
