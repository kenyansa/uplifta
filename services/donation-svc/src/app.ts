import type { Authenticate } from "@uplifta/auth";
import { createApp, type App } from "@uplifta/service";
import type { Engine } from "./donations.ts";
import { registerDonationMetrics } from "./metrics.ts";
import { registerRoutes } from "./routes.ts";

export interface Dependencies extends Engine {
  version: string;
  authenticate: Authenticate;
  /** Public: the website loads PayPal's card fields with it. */
  payPalClientId: string;
}

export function buildApp({ version, authenticate, payPalClientId, ...engine }: Dependencies): App {
  const app = createApp({
    service: "donation-svc",
    version,
    logger: engine.logger,
    authenticate,
    checks: { postgres: () => engine.pool.query("SELECT 1") },
  });
  registerDonationMetrics(app);
  registerRoutes(app, engine, payPalClientId);
  return app;
}
