import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { CLIENT_NETWORK } from "@uplifta/auth";
import { createLogger } from "@uplifta/logger";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { LOCK_MS } from "../src/app.ts";
import { gatewayConfig } from "../src/config.ts";
import { createRateLimiter, networkOf } from "../src/rate-limit.ts";
import { DEFAULT_TIMEOUT_MS, ROUTES } from "../src/routes.ts";
import { startGateway, type TestGateway } from "./helpers.ts";

let gateway: TestGateway;
beforeAll(async () => {
  gateway = await startGateway(inject("pgUrl"), inject("redisUrl"));
});
afterAll(() => gateway.close());
beforeEach(() => {
  gateway.upstream.received.length = 0;
  gateway.lines.length = 0;
  gateway.upstream.respond = () => Promise.resolve({ body: '{"ok":true}' });
});

const token = (id = "u1") =>
  gateway.auth.userToken({
    id,
    roles: ["verifier"],
    countries: ["KE"],
    programmes: ["p1"],
    claims: { email: "v@example.org" },
  });
const get = async (url: string, headers: Record<string, string> = {}) =>
  gateway.app.inject({ url, headers: { authorization: `Bearer ${await token()}`, ...headers } });

describe("who is calling", () => {
  it("the service hears who the user is, and never sees their own token", async () => {
    const own = await token();
    const response = await get("/api/things/7?b=2&a=%20x", { authorization: `Bearer ${own}` });
    expect(response.json()).toEqual({ ok: true });
    const [seen] = gateway.upstream.received;
    expect(seen).toMatchObject({
      method: "GET",
      url: "/things/7?b=2&a=%20x",
      caller: {
        type: "user",
        id: "u1",
        roles: ["verifier"],
        countries: ["KE"],
        programmes: ["p1"],
      },
    });
    expect(JSON.stringify(seen?.headers)).not.toContain(own);
    expect(JSON.stringify(seen?.headers)).not.toContain(own.split(".")[2]);
    expect(seen?.headers["x-request-id"]).toBe(response.headers["x-request-id"]);
  });

  it("no token is kept: not in the database, not in the logs", async () => {
    const own = await token();
    await gateway.app.inject({
      method: "POST",
      url: "/api/things",
      payload: "{}",
      headers: { authorization: `Bearer ${own}`, "idempotency-key": randomUUID() },
    });
    const { rows } = await gateway.pool.query<Record<string, unknown>>(
      "SELECT * FROM idempotency_keys",
    );
    const kept = rows
      .flatMap((row) => Object.values(row))
      .map((v) => (Buffer.isBuffer(v) ? v.toString("latin1") : String(v)))
      .join();
    for (const part of own.split(".")) expect(kept + gateway.lines.join()).not.toContain(part);
  });

  it("refuses bad, expired and internal tokens itself", async () => {
    const { auth } = gateway;
    const bad = [
      ["", "unauthenticated"],
      ["Bearer nonsense", "invalid_token"],
      [
        `Bearer ${await auth.userToken({ roles: ["donor"], claims: { iat: 1, exp: 2 } })}`,
        "token_expired",
      ],
      [
        `Bearer ${await auth.userToken({ roles: ["admin"], claims: { amr: ["pwd"] } })}`,
        "mfa_required",
      ],
      [`Bearer ${await auth.serviceToken("payout-svc", "api-gateway")}`, "invalid_token"],
      [`Bearer ${await auth.userContext({ roles: ["admin"] }, "api-gateway")}`, "invalid_token"],
      [`Bearer ${await auth.userContext({ roles: ["admin"] }, "registry-svc")}`, "invalid_token"],
    ];
    for (const [authorization = "", code] of bad) {
      const response = await get("/api/things/1", { authorization });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ code });
    }
    expect(gateway.upstream.received).toHaveLength(0);
  });

  it("on an open route, the service hears from the gateway itself", async () => {
    const response = await gateway.app.inject({
      method: "POST",
      url: "/api/gifts",
      payload: "{}",
      headers: { "idempotency-key": randomUUID() },
    });
    expect(response.statusCode).toBe(200);
    expect(gateway.upstream.received[0]?.caller).toEqual({ type: "service", id: "api-gateway" });
  });

  it("on an open route, a signed-in user is still themselves, and a bad token is refused", async () => {
    const give = async (authorization: string) =>
      gateway.app.inject({
        method: "POST",
        url: "/api/gifts",
        payload: "{}",
        headers: { "idempotency-key": randomUUID(), authorization },
      });
    expect((await give(`Bearer ${await token("u7")}`)).statusCode).toBe(200);
    expect(gateway.upstream.received[0]?.caller).toMatchObject({ type: "user", id: "u7" });
    for (const bad of ["Bearer nonsense", "", "Basic eDp5"]) {
      expect((await give(bad)).statusCode, bad).toBe(401);
    }
    expect(gateway.upstream.received).toHaveLength(1);
  });

  it("a webhook passes byte for byte with its signature, needs no key, and can be repeated", async () => {
    const payload = '{ "a":1 }';
    for (let n = 0; n < 2; n++) {
      const response = await gateway.app.inject({
        method: "POST",
        url: "/api/hooks",
        payload,
        headers: { "content-type": "application/json", "x-signature": "s", "x-other": "o" },
      });
      expect(response.statusCode).toBe(200);
    }
    expect(gateway.upstream.received).toHaveLength(2);
    const [seen] = gateway.upstream.received;
    expect(seen?.body.toString()).toBe(payload);
    expect(seen?.headers["x-signature"]).toBe("s");
    expect(seen?.headers["x-other"]).toBeUndefined();
    expect(seen?.caller).toEqual({ type: "service", id: "api-gateway" });
  });

  it("the user is told when the service says no, but not when it refuses the gateway", async () => {
    gateway.upstream.respond = () => Promise.resolve({ status: 403, body: '{"code":"forbidden"}' });
    expect((await get("/api/things/1")).statusCode).toBe(403);
    gateway.upstream.respond = () => Promise.resolve({ status: 401 });
    expect((await get("/api/things/1")).statusCode).toBe(502);
  });
});

describe("what gets through", () => {
  it("only listed routes: no path can reach another endpoint", async () => {
    // Over a socket: URL parsers tidy dots away before a request is sent, and
    // someone looking for a way in does not use one.
    const address = new URL(await gateway.app.listen({ host: "127.0.0.1", port: 0 }));
    const authorization = `Bearer ${await token()}`;
    const raw = (path: string) =>
      new Promise<number | undefined>((resolve, reject) => {
        httpRequest(
          { host: address.hostname, port: address.port, path, headers: { authorization } },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        )
          .on("error", reject)
          .end();
      });
    for (const path of [
      "/things/1",
      "/api/things/1/secret",
      "/api/things/..",
      "/api/things/%2e%2e",
      "/api/things/../parts",
      "/api/things/%2e%2e/parts",
      "/api/things/./parts",
      "/api/things//parts",
      "/api/things/../../things/1",
    ]) {
      expect(await raw(path), path).toBe(404);
    }
    expect(gateway.upstream.received).toHaveLength(0);
    expect(await raw("/api/things/1")).toBe(200);
    gateway.upstream.received.length = 0;
    await get("/api/things/a%2F..%2Fsecret%3Fx");
    expect(gateway.upstream.received[0]?.url).toBe("/things/a%2F..%2Fsecret%3Fx");
  });

  it("only listed headers, both ways", async () => {
    gateway.upstream.respond = () =>
      Promise.resolve({ headers: { "x-internal": "1", "set-cookie": "a=b", server: "node" } });
    const response = await get("/api/things/1", {
      cookie: "a=b",
      "x-forwarded-for": "1.2.3.4",
      "x-user-id": "admin",
      "accept-language": "sw",
    });
    const sent = gateway.upstream.received[0]?.headers ?? {};
    expect(sent["accept-language"]).toBe("sw");
    for (const name of ["cookie", "x-forwarded-for", "x-user-id"]) {
      expect(sent[name], name).toBeUndefined();
    }
    for (const name of ["x-internal", "set-cookie", "server"]) {
      expect(response.headers[name], name).toBeUndefined();
    }
  });

  it("where the caller is, for the risk rules, only to routes that need it", async () => {
    const send = (url: string) =>
      gateway.app.inject({
        method: "POST",
        url,
        remoteAddress: "2001:db8:1:2:3:4:5:6",
        // What the caller says about it counts for nothing.
        headers: { "idempotency-key": randomUUID(), [CLIENT_NETWORK]: "203.0.113.7" },
        payload: {},
      });
    await send("/api/gifts");
    expect(gateway.upstream.received[0]?.headers[CLIENT_NETWORK]).toBe("2001:db8:1:2::/64");
    await send("/api/hooks");
    expect(gateway.upstream.received[1]?.headers[CLIENT_NETWORK]).toBeUndefined();
  });

  it("a body byte for byte, whatever it is", async () => {
    const payload = Buffer.from('{ "b":1,\n"a" : "é" }');
    await gateway.app.inject({
      method: "POST",
      url: "/api/things",
      payload,
      headers: {
        authorization: `Bearer ${await token()}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
    });
    expect(gateway.upstream.received[0]?.body.equals(payload)).toBe(true);
  });

  it("the gateway's real routes all have an address, and end before the lock does", () => {
    const { upstreams } = gatewayConfig(
      ROUTES.map((route) => route.service),
      { REDIS_PASSWORD: "x" },
    );
    expect(upstreams).toEqual({
      "donation-svc": "http://127.0.0.1:4001",
      "ledger-svc": "http://127.0.0.1:4002",
      "risk-svc": "http://127.0.0.1:4003",
      "registry-svc": "http://127.0.0.1:4005",
      "vault-svc": "http://127.0.0.1:4006",
      "recon-svc": "http://127.0.0.1:4007",
      "payout-svc": "http://127.0.0.1:4004",
      "rail-simulator": "http://127.0.0.1:4011",
      "signin-svc": "http://127.0.0.1:4012",
      "audit-svc": "http://127.0.0.1:4008",
      "notify-svc": "http://127.0.0.1:4009",
      "insights-svc": "http://127.0.0.1:4010",
    });
    for (const { timeoutMs = DEFAULT_TIMEOUT_MS } of ROUTES) {
      expect(timeoutMs).toBeLessThanOrEqual(LOCK_MS - 10_000);
    }
  });
});

describe("headers for browsers", () => {
  it("security headers are on every answer, errors included", async () => {
    for (const url of ["/api/things/1", "/nowhere"]) {
      const { headers } = await get(url);
      expect(headers["content-security-policy"]).toContain("default-src 'none'");
      expect(headers["x-content-type-options"]).toBe("nosniff");
      expect(headers["strict-transport-security"]).toMatch(/max-age/);
      expect(headers["cache-control"]).toBe("no-store");
    }
  });

  it("only our own apps' origins may read an answer, and never with cookies", async () => {
    const ours = await get("/api/things/1", { origin: "http://localhost:5172" });
    expect(ours.headers["access-control-allow-origin"]).toBe("http://localhost:5172");
    expect(ours.headers["access-control-allow-credentials"]).toBeUndefined();
    for (const origin of ["https://evil.test", "null", "http://localhost:51720"]) {
      const theirs = await get("/api/things/1", { origin });
      expect(theirs.headers["access-control-allow-origin"], origin).toBeUndefined();
    }
    // The app must be able to read why it was refused.
    const refused = await get("/api/things/1", {
      origin: "http://localhost:5172",
      authorization: "",
    });
    expect(refused.statusCode).toBe(401);
    expect(refused.headers["access-control-allow-origin"]).toBe("http://localhost:5172");
  });

  it("a preflight is answered without a token", async () => {
    const preflight = (origin: string) =>
      gateway.app.inject({
        method: "OPTIONS",
        url: "/api/things",
        headers: { origin, "access-control-request-method": "POST" },
      });
    const ours = await preflight("http://localhost:5172");
    expect(ours.statusCode).toBe(204);
    expect(ours.headers["access-control-allow-headers"]).toContain("idempotency-key");
    const theirs = await preflight("https://evil.test");
    expect(theirs.headers["access-control-allow-headers"]).toBeUndefined();
    expect(theirs.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("rate limits", () => {
  const tight = (trustedProxies?: string[]) =>
    startGateway(inject("pgUrl"), inject("redisUrl"), {
      limits: {
        ip: { burst: 6, perSecond: 0.01 },
        principal: { burst: 3, perSecond: 0.01 },
      },
      ...(trustedProxies === undefined ? {} : { trustedProxies }),
    });

  it("count for a person wherever they call from, and for an address whoever calls", async () => {
    const limited = await tight(["127.0.0.1"]);
    const run = randomUUID();
    const ip = (n: number) => `2001:db8:${run.slice(0, 4)}:${String(n)}::1`;
    const call = async (user: string, from: string) =>
      limited.app.inject({
        url: "/api/things/1",
        headers: {
          authorization: `Bearer ${await limited.auth.userToken({ id: user, roles: ["donor"] })}`,
          "x-forwarded-for": from,
        },
      });
    const codes: number[] = [];
    for (const n of [1, 2, 3, 4]) codes.push((await call(`${run}-a`, ip(n))).statusCode);
    expect(codes).toEqual([200, 200, 200, 429]);

    const many: number[] = [];
    for (let i = 0; i < 7; i++) many.push((await call(`${run}-b${String(i)}`, ip(9))).statusCode);
    expect(many).toEqual([200, 200, 200, 200, 200, 200, 429]);
    const refused = await call(`${run}-c`, ip(9));
    expect(refused.json()).toMatchObject({ code: "too_many_requests" });
    expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
    await limited.close();
  });

  it("cannot be dodged with a made-up X-Forwarded-For, and cover guessed tokens", async () => {
    const limited = await tight();
    await limited.limiter.take("warm", { burst: 1, perSecond: 1 });
    const address = `10.${
      randomUUID().replace(/\D/g, "").slice(0, 6).match(/../g)?.map(Number).join(".") ?? "0.0.0"
    }`;
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) {
      const response = await limited.app.inject({
        url: "/api/things/1",
        remoteAddress: address,
        headers: { authorization: "Bearer guess", "x-forwarded-for": `9.9.9.${String(i)}` },
      });
      codes.push(response.statusCode);
    }
    expect(codes).toEqual([401, 401, 401, 401, 401, 401, 429]);
    await limited.close();
  });

  it("are exact when requests come at once, and refill", async () => {
    const name = randomUUID();
    const rule = { burst: 10, perSecond: 5 };
    const waits = await Promise.all(
      Array.from({ length: 40 }, () => gateway.limiter.take(name, rule)),
    );
    expect(waits.filter((wait) => wait === 0).length).toBeLessThanOrEqual(12);
    expect(waits.filter((wait) => wait === 0).length).toBeGreaterThanOrEqual(10);
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(await gateway.limiter.take(name, rule)).toBe(0);
  });

  it("are off while redis is down, with an error in the logs, and requests go on", async () => {
    const lines: string[] = [];
    const logger = createLogger({
      service: "x",
      destination: { write: (line: string) => lines.push(line) },
    });
    const limiter = await createRateLimiter("redis://127.0.0.1:1", logger);
    expect(await limiter.take("a", { burst: 1, perSecond: 1 })).toBe(0);
    expect(await limiter.take("a", { burst: 1, perSecond: 1 })).toBe(0);
    expect(lines.join()).toContain("rate limits are off");
    await expect(limiter.ping()).rejects.toThrow();
    limiter.close();
  });

  it("count an IPv6 customer's whole network as one", () => {
    expect(networkOf("203.0.113.9")).toBe("203.0.113.9");
    expect(networkOf("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(networkOf("2001:db8:1:2:a:b:c:d")).toBe("2001:db8:1:2::/64");
    expect(networkOf("2001:DB8:1:2::9")).toBe("2001:db8:1:2::/64");
    expect(networkOf("2001:db8::9")).toBe("2001:db8:0:0::/64");
    expect(networkOf("::1")).toBe("0:0:0:0::/64");
  });
});

describe("operations", () => {
  it("is ready when its database and redis are", async () => {
    expect((await gateway.app.inject("/ready")).json()).toEqual({
      status: "ready",
      checks: { postgres: "ok", redis: "ok" },
    });
  });

  it("assumes nothing in production, and names what is missing", () => {
    expect(() => gatewayConfig(["ledger-svc"], { NODE_ENV: "production" })).toThrow(
      /REDIS_URL, AUTH_ISSUER, CORS_ORIGINS, LEDGER_SVC_URL/,
    );
  });
});
