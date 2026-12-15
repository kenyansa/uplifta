import { createTestAuth } from "@uplifta/auth/testing";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import type { App } from "@uplifta/service";
import { createOwnedTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { migrationSets } from "../src/server.ts";

const auth = await createTestAuth();
const authenticate = auth.authenticatorOf("ledger-svc");
let pool: Pool;
let app: App;

beforeAll(async () => {
  const { url, ownerUrl } = await createOwnedTestDatabase(inject("pgUrl"), "ledger_svc");
  await migrate({ url: ownerUrl, sets: migrationSets });
  pool = createPool({ url, applicationName: "ledger-svc-test" });
  const logger = createLogger({ service: "ledger-svc", level: "silent" });
  app = buildApp({ version: "test", logger, pool, authenticate });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe("ledger-svc", () => {
  it("is healthy", async () => {
    const response = await app.inject("/health");
    expect(response.json()).toEqual({ status: "ok", service: "ledger-svc", version: "test" });
  });

  it("is ready once its database answers", async () => {
    const response = await app.inject("/ready");
    expect(response.json()).toEqual({ status: "ready", checks: { postgres: "ok" } });
  });

  it("is not ready when its database is gone", async () => {
    const gone = createPool({ url: "postgres://x:x@127.0.0.1:1/x", applicationName: "gone" });
    const logger = createLogger({ service: "ledger-svc", level: "silent" });
    const broken = buildApp({ version: "test", logger, pool: gone, authenticate });
    expect((await broken.inject("/ready")).statusCode).toBe(503);
    await broken.close();
    await gone.end();
  });
});
