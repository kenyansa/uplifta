// Routes whose answer is personal data: nothing of them is kept (ADR-0011).
import { afterAll, beforeAll, beforeEach, expect, inject, it } from "vitest";
import { ROUTES } from "../src/routes.ts";
import { startGateway, type TestGateway } from "./helpers.ts";

let gateway: TestGateway;
beforeAll(async () => {
  gateway = await startGateway(inject("pgUrl"), inject("redisUrl"));
});
afterAll(() => gateway.close());
beforeEach(() => {
  gateway.upstream.received.length = 0;
  gateway.upstream.respond = () => Promise.resolve({ body: '{"value":"Achieng Odhiambo"}' });
});

const reveal = async (headers: Record<string, string> = {}) =>
  gateway.app.inject({
    method: "POST",
    url: "/api/reveal/tok_full_name_0123",
    payload: { reason: "Checking 990000123 against the card" },
    headers: {
      authorization: `Bearer ${await gateway.auth.userToken({ roles: ["verifier"] })}`,
      "content-type": "application/json",
      ...headers,
    },
  });

it("need no Idempotency-Key, keep nothing, and say so to the browser", async () => {
  const first = await reveal();
  expect(first.statusCode).toBe(200);
  expect(first.headers["cache-control"]).toBe("no-store");
  expect(first.json()).toEqual({ value: "Achieng Odhiambo" });
  // A key, if one comes, changes nothing: both reach the vault, which audits both.
  await reveal({ "idempotency-key": "reveal-key-00000001" });
  await reveal({ "idempotency-key": "reveal-key-00000001" });
  expect(gateway.upstream.received).toHaveLength(3);
  const { rows } = await gateway.pool.query<{ row: string }>(
    "SELECT k::text AS row FROM idempotency_keys k",
  );
  expect(rows).toEqual([]);
  expect(gateway.lines.join()).not.toMatch(/Achieng|990000123/);
});

it("still need a signed-in member of staff", async () => {
  const response = await gateway.app.inject({
    method: "POST",
    url: "/api/reveal/tok_full_name_0123",
    payload: { reason: "Checking it" },
  });
  expect(response.statusCode).toBe(401);
  expect(gateway.upstream.received).toHaveLength(0);
});

it("are reads of personal data, and only these", () => {
  const secret = ROUTES.filter((route) => route.secret === true).map(
    ({ method, path, service }) => `${method} ${path} ${service}`,
  );
  expect(secret).toEqual([
    "POST /api/beneficiaries/search registry-svc",
    "POST /api/vault/tokens/:token/detokenise vault-svc",
    "POST /api/vault/files/:token/read vault-svc",
  ]);
});
