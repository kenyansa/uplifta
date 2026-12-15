import { moneyWire } from "@uplifta/contracts";
import { createLogger } from "@uplifta/logger";
import { money } from "@uplifta/money";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { HttpProblem, createApp, type App } from "../src/index.ts";

let app: App;
let lines: string[];
let databaseUp: boolean;

beforeEach(() => {
  lines = [];
  databaseUp = true;
  app = createApp({
    service: "test-svc",
    version: "1.2.3",
    logger: createLogger({
      service: "test-svc",
      destination: { write: (l: string) => lines.push(l) },
    }),
    checks: {
      postgres: () =>
        databaseUp ? Promise.resolve() : Promise.reject(new Error("connect ECONNREFUSED 10.0.0.5")),
      slow: () => Promise.resolve(),
    },
    checkTimeoutMs: 100,
  });
  app.post(
    "/gifts/:id",
    {
      config: { access: "public" },
      schema: {
        params: z.object({ id: z.string().min(3) }),
        querystring: z.object({ limit: z.coerce.number().int().max(10).default(5) }),
        body: z.strictObject({ amount: moneyWire }),
        response: { 201: z.object({ id: z.string(), limit: z.number(), amount: moneyWire }) },
      },
    },
    async (request, reply) => {
      // Typed from the schema: amount is Money here, not its wire form.
      const { amount } = request.body;
      const doubled = money(amount.amount * 2n, amount.currency);
      const leaky = {
        id: request.params.id,
        limit: request.query.limit,
        amount: doubled,
        phone: "x",
      };
      return reply.code(201).send(leaky);
    },
  );
  const empty = {
    config: { access: "public" as const },
    schema: { response: { 200: z.object({}) } },
  };
  app.get("/boom", empty, () => {
    throw new Error("password=hunter2 for +254712345678");
  });
  app.get("/conflict", empty, () => {
    throw new HttpProblem(409, "batch_already_approved", "This batch has already been approved.");
  });
  app.get("/wrong", empty, () => ({ n: "not a number" }) as never);
  app.get(
    "/wrong-shape",
    {
      config: { access: "public" as const },
      schema: { response: { 200: z.object({ n: z.number() }) } },
    },
    () => ({ n: "secret-value" }) as never,
  );
});
afterEach(() => app.close());

const post = (payload: unknown, url = "/gifts/abc") =>
  app.inject({ method: "POST", url, payload: payload as object });
const logged = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);

describe("validation", () => {
  it("decodes the request and encodes the response with the route's Zod schemas", async () => {
    const response = await post({ amount: { amount_minor: "5000", currency: "GBP" } });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({
      id: "abc",
      limit: 5,
      amount: { amount_minor: "10000", currency: "GBP" },
    }); // and `phone`, which the schema does not name, is not sent
  });

  it("answers a bad body, params or query with 400 problem+json naming each field", async () => {
    const body = await post({ amount: { amount_minor: 50.5, currency: "GBP" }, extra: 1 });
    expect(body.statusCode).toBe(400);
    expect(body.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(body.json()).toMatchObject({
      type: "urn:uplifta:problem:validation_failed",
      title: "Bad Request",
      status: 400,
      code: "validation_failed",
      instance: "/gifts/abc",
    });
    const paths = body.json<{ errors: { path: string }[] }>().errors.map((e) => e.path);
    expect(paths).toContain("body.amount.amount_minor");

    const valid = { amount: { amount_minor: "1", currency: "GBP" } };
    for (const [url, path] of [
      ["/gifts/ab", "params.id"],
      ["/gifts/abc?limit=99", "querystring.limit"],
    ] as const) {
      const response = await post(valid, url);
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ errors: [{ path }] });
    }
  });

  it("turns a response that breaks its own schema into a 500, without sending it", async () => {
    const response = await app.inject("/wrong-shape");
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("secret-value");
    expect(lines.join()).toContain("response"); // logged for us
    expect(lines.join()).not.toContain("secret-value");
  });

  it("refuses a route that does not declare its responses", () => {
    expect(() => app.get("/undeclared", () => ({ phone: "+254712345678" }))).toThrow(
      /GET \/undeclared must declare a response schema/,
    );
  });
});

describe("errors (RFC 9457 problem+json, formerly RFC 7807)", () => {
  it("sends a deliberate problem as written", async () => {
    const response = await app.inject("/conflict");
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      code: "batch_already_approved",
      title: "Conflict",
      detail: "This batch has already been approved.",
    });
  });

  it("hides an unexpected error from the caller, and logs it scrubbed", async () => {
    const response = await app.inject("/boom");
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({
      code: "internal_error",
      title: "Internal Server Error",
    });
    expect(response.body).not.toContain("hunter2");
    const error = logged().find((l) => l["level"] === "error");
    expect(error).toMatchObject({ route: "/boom" });
    expect(lines.join()).not.toContain("712345678");
  });

  it("gives unknown routes, bad JSON and oversized bodies the same shape", async () => {
    const missing = await app.inject("/nope?email=jane@example.org");
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ code: "not_found", instance: "/nope" });

    const badJson = await app.inject({
      method: "POST",
      url: "/gifts/abc",
      headers: { "content-type": "application/json" },
      payload: "{oops",
    });
    expect(badJson.statusCode).toBe(400);
    expect(badJson.json()).toMatchObject({ code: "bad_request" });

    const big = await post({ amount: "x".repeat(2_000_000) });
    expect(big.statusCode).toBe(413);
    expect(big.headers["content-type"]).toMatch(/problem\+json/);
  });
});

describe("request ids and logs", () => {
  it("keeps a sane incoming x-request-id and replaces anything else", async () => {
    const kept = await app.inject({ url: "/health", headers: { "x-request-id": "req-12345678" } });
    expect(kept.headers["x-request-id"]).toBe("req-12345678");
    const replaced = await app.inject({
      url: "/health",
      headers: { "x-request-id": 'x" injected' },
    });
    expect(replaced.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("logs each request by route pattern, never by raw URL", async () => {
    await post({ amount: { amount_minor: "1", currency: "GBP" } }, "/gifts/jane-doe?limit=3");
    const entry = logged().find((l) => l["msg"] === "request completed");
    expect(entry).toMatchObject({ method: "POST", route: "/gifts/:id", status: 201 });
    expect(entry?.["request_id"]).toBeTypeOf("string");
    expect(lines.join()).not.toContain("jane-doe");
  });
});

describe("framework warnings", () => {
  it("name the route pattern, not the URL, when a handler bypasses the reply", async () => {
    app.get(
      "/twice/:name",
      { config: { access: "public" as const }, schema: { response: { 200: z.object({}) } } },
      async (_req, reply) => {
        reply.raw.end("{}");
        await Promise.resolve();
        return {};
      },
    );
    await app.inject("/twice/jane-doe");
    expect(lines.join()).toContain("reply was already sent");
    expect(lines.join()).toContain("/twice/:name");
    expect(lines.join()).not.toContain("jane-doe");
  });
});

describe("operational endpoints", () => {
  it("/health answers without touching dependencies", async () => {
    databaseUp = false;
    const response = await app.inject("/health");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok", service: "test-svc", version: "1.2.3" });
  });

  it("/ready reports each check, and 503 without the reason when one fails", async () => {
    expect((await app.inject("/ready")).json()).toEqual({
      status: "ready",
      checks: { postgres: "ok", slow: "ok" },
    });
    databaseUp = false;
    const response = await app.inject("/ready");
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      status: "not_ready",
      checks: { postgres: "failed", slow: "ok" },
    });
    expect(response.body).not.toContain("10.0.0.5");
  });

  it("/ready fails a check that hangs instead of hanging with it", async () => {
    const hung = createApp({
      service: "hung-svc",
      version: "1",
      logger: createLogger({ service: "hung-svc", level: "silent" }),
      checks: { kafka: () => new Promise(() => undefined) },
      checkTimeoutMs: 50,
    });
    expect((await hung.inject("/ready")).statusCode).toBe(503);
    await hung.close();
  });

  it("/metrics has request timings by route pattern, and process metrics", async () => {
    await app.inject("/conflict");
    await app.inject("/no/such/route");
    const response = await app.inject("/metrics");
    expect(response.headers["content-type"]).toMatch(/^text\/plain/);
    expect(response.body).toContain(
      'http_request_duration_seconds_count{service="test-svc",method="GET",route="/conflict",status="409"} 1',
    );
    expect(response.body).toContain('route="unmatched"'); // raw URLs would be unbounded labels
    expect(response.body).not.toContain("/no/such/route");
    expect(response.body).toContain("process_cpu_seconds_total");
  });
});
