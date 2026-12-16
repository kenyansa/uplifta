import type { Authenticate } from "@uplifta/auth";
import { createApp, type App } from "@uplifta/service";
import type { Engine } from "./donations.ts";
import { registerRoutes } from "./routes.ts";

export interface Dependencies extends Engine {
  version: string;
  authenticate: Authenticate;
}

export function buildApp({ version, authenticate, ...engine }: Dependencies): App {
  const app = createApp({
    service: "donation-svc",
    version,
    logger: engine.logger,
    authenticate,
    checks: { postgres: () => engine.pool.query("SELECT 1") },
  });
  registerRoutes(app, engine);
  return app;
}
