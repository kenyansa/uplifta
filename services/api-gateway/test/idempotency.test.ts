// A request sent twice is carried out once (spec §5.2).
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { startGateway, type TestGateway } from "./helpers.ts";

let gateway: TestGateway;
let bearer: string;
beforeAll(async () => {
  gateway = await startGateway(inject("pgUrl"), inject("redisUrl"));
});
afterAll(() => gateway.close());
beforeEach(async () => {
  gateway.upstream.received.length = 0;
  gateway.upstream.respond = () =>
    Promise.resolve({
      status: 201,
      headers: { location: "/x/1" },
      body: `{"id":"${randomUUID()}"}`,
    });
  bearer = `Bearer ${await gateway.auth.userToken({ id: "u1", roles: ["donor"] })}`;
});

const send = (key: string | undefined, body = '{"amount":1}', extra: object = {}) =>
  gateway.app.inject({
    method: "POST",
    url: "/api/things",
    payload: body,
    headers: {
      authorization: bearer,
      "content-type": "application/json",
      ...(key === undefined ? {} : { "idempotency-key": key }),
    },
    ...extra,
  });
const calls = () => gateway.upstream.received.length;

describe("one key", () => {
  it("and one body: the stored response, without reaching the service", async () => {
    const key = randomUUID();
    const first = await send(key);
    const again = await send(key);
    expect([first.statusCode, again.statusCode]).toEqual([201, 201]);
    expect(again.body).toBe(first.body);
    expect(again.headers.location).toBe("/x/1");
    expect(again.headers["content-type"]).toBe(first.headers["content-type"]);
    expect(again.headers["idempotency-replayed"]).toBe("true");
    expect(first.headers["idempotency-replayed"]).toBeUndefined();
    expect(calls()).toBe(1);
  });

  it("and another body, or another address: 422", async () => {
    const key = randomUUID();
    await send(key);
    const other = await send(key, '{"amount":2}');
    expect(other.statusCode).toBe(422);
    expect(other.json()).toMatchObject({ code: "idempotency_key_reused" });
    expect((await send(key, undefined, { url: "/api/things?x=1" })).statusCode).toBe(422);
    expect(calls()).toBe(1);
  });

  it("twenty times at once: one is carried out, the others hear 409", async () => {
    let finish: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (finish = resolve));
    gateway.upstream.respond = async () => {
      await held;
      return { status: 201 };
    };
    const key = randomUUID();
    const all = Array.from({ length: 20 }, () => send(key));
    // The nineteen are answered while the first still runs.
    let refused = 0;
    for (const one of all) void one.then((r) => (refused += r.statusCode === 409 ? 1 : 0));
    await expect.poll(() => refused, { timeout: 8000 }).toBe(19);
    finish();
    const codes = (await Promise.all(all)).map((r) => r.statusCode).sort();
    expect(codes).toEqual([201, ...Array.from({ length: 19 }, () => 409)]);
    expect(calls()).toBe(1);
    expect((await send(key)).statusCode).toBe(201);
    expect(calls()).toBe(1);
  });

  it("from two people: two requests", async () => {
    const key = randomUUID();
    await send(key);
    bearer = `Bearer ${await gateway.auth.userToken({ id: "u2", roles: ["donor"] })}`;
    const other = await send(key);
    expect(other.headers["idempotency-replayed"]).toBeUndefined();
    expect(calls()).toBe(2);
  });
});

describe("a missing key", () => {
  it("is refused on anything that changes something, before the service hears of it", async () => {
    for (const key of [undefined, "", "short", "has spaces in it, which is no key"]) {
      const response = await send(key);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: "idempotency_key_required" });
    }
    expect(calls()).toBe(0);
  });
});

describe("what is remembered", () => {
  it("a refusal, because it is an answer too", async () => {
    gateway.upstream.respond = () => Promise.resolve({ status: 409, body: '{"code":"taken"}' });
    const key = randomUUID();
    await send(key);
    expect((await send(key)).json()).toEqual({ code: "taken" });
    expect(calls()).toBe(1);
  });

  it("but not a failure: the same request goes through again, under the same key", async () => {
    const key = randomUUID();
    for (const status of [500, 503, 429]) {
      gateway.upstream.respond = () => Promise.resolve({ status });
      expect((await send(key)).statusCode).toBe(status);
    }
    gateway.upstream.respond = () => Promise.resolve({ status: 201 });
    expect((await send(key)).statusCode).toBe(201);
    // So the service can tell that it is the same request.
    const keys = gateway.upstream.received.map((r) => r.headers["idempotency-key"]);
    expect(keys).toEqual([key, key, key, key]);
  });

  it("nor a timeout, whose outcome nobody knows; the body stays bound to the key", async () => {
    gateway.upstream.respond = () => new Promise(() => undefined);
    const impatient = { url: "/api/impatient" };
    const key = randomUUID();
    const late = await send(key, undefined, impatient);
    expect(late.statusCode).toBe(504);
    expect(late.json()).toMatchObject({ code: "service_timeout" });
    gateway.upstream.respond = () => Promise.resolve({ status: 201 });
    expect((await send(key, '{"amount":2}', impatient)).statusCode).toBe(422);
    expect((await send(key, undefined, impatient)).statusCode).toBe(201);
  });
});

it("without its store the gateway carries nothing out", async () => {
  const broken = await startGateway(inject("pgUrl"), inject("redisUrl"));
  await broken.pool.query("ALTER TABLE idempotency_keys RENAME TO gone");
  const token = await broken.auth.userToken({ roles: ["donor"] });
  const response = await broken.app.inject({
    method: "POST",
    url: "/api/things",
    payload: "{}",
    headers: { authorization: `Bearer ${token}`, "idempotency-key": randomUUID() },
  });
  expect(response.statusCode).toBe(503);
  expect(broken.upstream.received).toHaveLength(0);
  await broken.close();
});
