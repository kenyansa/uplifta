// The sign-in routes: the only ones that see a cookie (ADR-0008).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, inject, it } from "vitest";
import { startGateway, type TestGateway } from "./helpers.ts";

const PAGE = "http://localhost:5172";
let gateway: TestGateway;
beforeAll(async () => {
  gateway = await startGateway(inject("pgUrl"), inject("redisUrl"));
});
afterAll(() => gateway.close());
beforeEach(() => {
  gateway.upstream.received.length = 0;
  gateway.upstream.respond = () =>
    Promise.resolve({ headers: { "set-cookie": "s=new; HttpOnly" }, body: '{"token":"t0ken"}' });
});
const post = (url: string, headers: Record<string, string> = {}) =>
  gateway.app.inject({
    method: "POST",
    url,
    headers: { origin: PAGE, cookie: "s=old", "content-type": "application/json", ...headers },
    payload: "{}",
  });

it("pass the session cookie on, and back", async () => {
  const response = await post("/api/session");
  expect(response.statusCode).toBe(200);
  expect(response.headers["set-cookie"]).toBe("s=new; HttpOnly");
  const [seen] = gateway.upstream.received;
  expect(seen?.headers.cookie).toBe("s=old");
  expect(seen?.caller).toEqual({ type: "service", id: "api-gateway" });
});

it("are the only ones that do", async () => {
  const authorization = `Bearer ${await gateway.auth.donorToken("donor-1")}`;
  const response = await post("/api/things", { authorization, "idempotency-key": randomUUID() });
  expect(response.statusCode).toBe(200);
  expect(response.headers["set-cookie"]).toBeUndefined();
  const [seen] = gateway.upstream.received;
  expect(seen?.headers.cookie).toBeUndefined();
  expect(seen?.caller).toMatchObject({ type: "user", id: "donor-1", roles: ["donor"] });
});

it.each([
  ["another site", { origin: "https://evil.test" }],
  ["a sandboxed page", { origin: "null" }],
  ["no page at all", { origin: "" }],
])("refuse a call from %s before anything happens", async (_name, headers) => {
  const response = await post("/api/session", headers);
  expect(response.statusCode).toBe(403);
  expect(response.json()).toMatchObject({ code: "foreign_origin" });
  expect(gateway.upstream.received).toHaveLength(0);
});

it("store nothing: the answer holds a token", async () => {
  await post("/api/session", { "idempotency-key": "session-key-0000001" });
  await post("/api/session", { "idempotency-key": "session-key-0000001" });
  expect(gateway.upstream.received).toHaveLength(2);
  const { rows } = await gateway.pool.query<{ row: string }>(
    "SELECT k::text AS row FROM idempotency_keys k",
  );
  expect(rows.map(({ row }) => row).join()).not.toContain("session-key-0000001");
  expect(gateway.lines.join()).not.toMatch(/t0ken|s=old|s=new/);
});

it("can have a limit of their own for each address", async () => {
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await post("/api/links")).statusCode);
  expect(statuses).toEqual([200, 200, 429, 429]);
  expect((await post("/api/session")).statusCode).toBe(200);
});
