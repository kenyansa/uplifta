import { AuthError, type ServiceName } from "@uplifta/auth";
import { createTestAuth } from "@uplifta/auth/testing";
import { createLogger } from "@uplifta/logger";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp, principalOf, refuseAdmins, requireScope, type App } from "../src/index.ts";

const auth = await createTestAuth();
const lines: string[] = [];
let handled = 0;
let app: App;

const build = (authenticate = auth.authenticatorOf("registry-svc")) =>
  createApp({
    service: "registry-svc",
    version: "1",
    logger: createLogger({
      service: "registry-svc",
      destination: { write: (line: string) => lines.push(line) },
    }),
    checks: {},
    authenticate,
  });

beforeAll(() => {
  app = build();
  app.post(
    "/verify/:country",
    {
      config: { access: { users: ["verifier"], services: ["payout-svc"] } },
      schema: {
        params: z.object({ country: z.string() }),
        body: z.strictObject({ ok: z.boolean() }),
        response: { 200: z.object({ caller: z.string() }) },
      },
    },
    (request) => {
      requireScope(request, { country: request.params.country });
      handled++;
      const { type, id } = principalOf(request);
      return { caller: `${type}:${id}` };
    },
  );
});
beforeEach(() => {
  handled = 0;
  lines.length = 0;
});
afterAll(() => app.close());

const send = (
  authorization?: string,
  { country = "KE", payload = { ok: true } }: { country?: string; payload?: object } = {},
) =>
  app.inject({
    method: "POST",
    url: `/verify/${country}`,
    payload,
    headers: authorization === undefined ? {} : { authorization },
  });
const guarded = {
  config: { access: { users: ["auditor"] as const } },
  schema: { response: { 200: z.object({}) } },
};
const verifier = (to: ServiceName = "registry-svc") =>
  auth.userContext({ id: "v-1", roles: ["verifier"], countries: ["KE"] }, to);

describe("a protected route", () => {
  it("answers callers it names, and knows who they are", async () => {
    const user = await send(`Bearer ${await verifier()}`);
    expect(user.json()).toEqual({ caller: "user:v-1" });
    const service = await send(`Bearer ${await auth.serviceToken("payout-svc", "registry-svc")}`);
    expect(service.json()).toEqual({ caller: "service:payout-svc" });
    expect(lines.join()).toContain('"principal_id":"v-1"');
  });

  it("answers 401 without a usable token, before looking at the request", async () => {
    const invalid = { ok: "not a boolean" };
    for (const header of [undefined, "", "Basic abc", "Bearer", "Bearer a b", "Bearer x.y.z"]) {
      const response = await send(header, { payload: invalid });
      expect(response.statusCode, header).toBe(401);
      expect(response.headers["www-authenticate"]).toMatch(/^Bearer/);
      expect(response.headers["content-type"]).toContain("application/problem+json");
    }
    expect(handled).toBe(0);
  });

  it("says when a token has expired, so the app can refresh it", async () => {
    const expired = build(() => Promise.reject(new AuthError("token_expired", "old")));
    expired.get("/x", guarded, () => ({}));
    const response = await expired.inject({ url: "/x", headers: { authorization: "Bearer x" } });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: "token_expired" });
    await expired.close();
  });

  it("answers 403 to a caller it does not name", async () => {
    const admin = await auth.userContext({ roles: ["admin"], countries: ["*"] }, "registry-svc");
    const recon = await auth.serviceToken("recon-svc", "registry-svc");
    for (const token of [admin, recon]) {
      const response = await send(`Bearer ${token}`);
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ code: "forbidden" });
    }
    expect(handled).toBe(0);
  });

  it("answers 403 when the record is in another country", async () => {
    const response = await send(`Bearer ${await verifier()}`, { country: "UG" });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: "out_of_scope" });
    expect(handled).toBe(0);
  });

  it("fails closed with 503 when tokens cannot be checked", async () => {
    const down = build(() => Promise.reject(new AuthError("auth_unavailable", "keys are down")));
    down.get("/x", guarded, () => ({}));
    const response = await down.inject({ url: "/x", headers: { authorization: "Bearer x" } });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain("keys are down");
    await down.close();
  });

  it("never logs a token", async () => {
    const good = await verifier();
    const bad = await verifier("vault-svc");
    await send(`Bearer ${good}`);
    await send(`Bearer ${bad}`);
    expect(lines.join()).toContain("token refused");
    for (const token of [good, bad]) expect(lines.join()).not.toContain(token.split(".")[2]);
  });
});

describe("a route that does not say who may call it", () => {
  const schema = { response: { 200: z.object({}) } };

  it("stops the service from starting", () => {
    expect(() => build().get("/open", { schema }, () => ({}))).toThrow(/who may call it/);
  });

  it("and so does a protected one with nothing to check tokens", () => {
    const logger = createLogger({ service: "x", level: "silent" });
    const bare = createApp({ service: "x", version: "1", logger, checks: {} });
    expect(() =>
      bare.get("/x", { config: { access: { users: ["admin"] } }, schema }, () => ({})),
    ).toThrow(/authenticate/);
  });
});

it("an admin approves no payment, whatever other roles they have", () => {
  const user = (...roles: ("admin" | "finance_approver")[]) =>
    ({ type: "user", id: "u", roles, countries: ["*"], programmes: ["*"] }) as const;
  expect(() => {
    refuseAdmins(user("finance_approver", "admin"));
  }).toThrow("Admins cannot approve payments.");
  expect(() => {
    refuseAdmins(user("finance_approver"));
    refuseAdmins({ type: "service", id: "payout-svc" });
  }).not.toThrow();
});
