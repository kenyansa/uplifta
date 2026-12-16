import { createEdgeAuthenticator, createUserContexts, parsePublicKeys } from "@uplifta/auth";
import { createPool, migrate } from "@uplifta/db";
import { idempotencyMigrations, pruneIdempotencyKeys } from "@uplifta/idempotency";
import {
  runService,
  serviceConfig,
  servicePrivateKey,
  serviceTokens,
  startDaily,
} from "@uplifta/service";
import type { Telemetry } from "@uplifta/service/telemetry";
import { buildApp } from "./app.ts";
import { gatewayConfig } from "./config.ts";
import { createRateLimiter } from "./rate-limit.ts";
import { ROUTES } from "./routes.ts";

const NIGHTLY_HOUR_UTC = 3;
const KEY_RETENTION_HOURS = 24;

export async function start(telemetry: Telemetry): Promise<void> {
  const config = serviceConfig({ service: "api-gateway", port: 4000 });
  const gateway = gatewayConfig(ROUTES.map((route) => route.service));
  const contexts = createUserContexts({ privateKey: servicePrivateKey("api-gateway") });
  const tokens = serviceTokens("api-gateway");
  await runService({
    ...config,
    telemetry,
    start: async ({ logger, onShutdown }) => {
      await migrate({ url: config.databaseUrl, sets: [idempotencyMigrations] });
      const pool = createPool({
        url: config.databaseUrl,
        applicationName: config.service,
        onIdleError: (error) => {
          logger.warn({ err: error }, "idle database connection lost");
        },
      });
      onShutdown("postgres", () => pool.end());
      const limiter = await createRateLimiter(gateway.redisUrl, logger);
      onShutdown("redis", () => {
        limiter.close();
      });
      const nightly = startDaily(NIGHTLY_HOUR_UTC, async () => {
        try {
          await pruneIdempotencyKeys(pool, { retentionHours: KEY_RETENTION_HOURS });
        } catch (error) {
          logger.error({ err: error }, "could not prune idempotency keys");
        }
      });
      onShutdown("nightly jobs", () => nightly.stop());
      return buildApp({
        version: config.version,
        logger,
        pool,
        limiter,
        authenticate: createEdgeAuthenticator({
          ...gateway.edge,
          serviceKeys: parsePublicKeys(config.servicePublicKeys),
        }),
        contexts,
        tokens,
        upstreams: gateway.upstreams,
        corsOrigins: gateway.corsOrigins,
        trustedProxies: gateway.trustedProxies,
      });
    },
  });
}
