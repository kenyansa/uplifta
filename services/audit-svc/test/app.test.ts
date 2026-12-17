import { createTestAuth, whoMayCall } from "@uplifta/auth/testing";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import type { App } from "@uplifta/service";
import { createOwnedTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { fileAnchorStore } from "../src/anchors.ts";
import { migrationSets } from "../src/server.ts";

const auth = await createTestAuth();
const authenticate = auth.authenticatorOf("audit-svc");
let pool: Pool;
let app: App;
const anchors = fileAnchorStore("/nonexistent");

beforeAll(async () => {
  const { url, ownerUrl } = await createOwnedTestDatabase(inject("pgUrl"), "audit_svc");
  await migrate({ url: ownerUrl, sets: migrationSets });
  pool = createPool({ url, applicationName: "audit-svc-test" });
  const logger = createLogger({ service: "audit-svc", level: "silent" });
  app = buildApp({ version: "test", logger, pool, anchors, authenticate });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe("audit-svc", () => {
  it("is healthy", async () => {
    const response = await app.inject("/health");
    expect(response.json()).toEqual({ status: "ok", service: "audit-svc", version: "test" });
  });

  it("is ready once its database answers", async () => {
    const response = await app.inject("/ready");
    expect(response.json()).toEqual({ status: "ready", checks: { postgres: "ok" } });
  });

  it("is not ready when its database is gone", async () => {
    const gone = createPool({ url: "postgres://x:x@127.0.0.1:1/x", applicationName: "gone" });
    const logger = createLogger({ service: "audit-svc", level: "silent" });
    const broken = buildApp({ version: "test", logger, pool: gone, anchors, authenticate });
    expect((await broken.inject("/ready")).statusCode).toBe(503);
    await broken.close();
    await gone.end();
  });

  it.each(["/audit/verify", "/audit/events"])("lets only auditors call %s", async (url) => {
    const guarded = [...app.access].filter(([, access]) => access !== "public");
    expect(guarded.map(([route]) => route)).toEqual(["GET /audit/events", "GET /audit/verify"]);
    const allowed = await whoMayCall(auth, "audit-svc", async (headers) => {
      return (await app.inject({ url, headers })).statusCode;
    });
    expect(allowed).toEqual({ users: ["auditor"], services: [], anonymous: false });
  });
});
