import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createServiceTokens,
  createUserContexts,
  parsePrivateKey,
  type Principal,
  type ServiceName,
} from "@uplifta/auth";
import { createTestAuth, type TestAuth } from "@uplifta/auth/testing";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { idempotencyMigrations } from "@uplifta/idempotency";
import { createLogger } from "@uplifta/logger";
import type { App } from "@uplifta/service";
import { createTestDatabase } from "@uplifta/test-utils";
import type { LIMITS } from "../src/app.ts";
import { buildApp } from "../src/app.ts";
import { createRateLimiter, type RateLimiter } from "../src/rate-limit.ts";
import type { ProxyRoute } from "../src/routes.ts";

export interface Received {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
  /** Who the service's own check says is calling. */
  caller: Principal;
}
export interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

/** Stands in for a service: a real HTTP server that checks tokens for real. */
export async function startUpstream(auth: TestAuth, service: ServiceName = "registry-svc") {
  const authenticate = auth.authenticatorOf(service);
  const received: Received[] = [];
  const upstream = {
    received,
    respond: ((): Promise<Reply> => Promise.resolve({})) as (r: Received) => Promise<Reply>,
    url: "",
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const entry: Received = {
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks),
        caller: await authenticate(request.headers.authorization?.slice(7) ?? ""),
      };
      received.push(entry);
      const { status = 200, headers = {}, body = "{}" } = await upstream.respond(entry);
      response.writeHead(status, { "content-type": "application/json", ...headers }).end(body);
    })().catch(() => response.writeHead(401).end());
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  upstream.url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return upstream;
}
export type Upstream = Awaited<ReturnType<typeof startUpstream>>;

export const TEST_ROUTES: ProxyRoute[] = [
  { method: "GET", path: "/api/things/:id", service: "registry-svc", upstream: "/things/:id" },
  {
    method: "GET",
    path: "/api/things/:id/parts",
    service: "registry-svc",
    upstream: "/things/:id/parts",
  },
  { method: "POST", path: "/api/things", service: "registry-svc", upstream: "/things" },
  {
    method: "POST",
    path: "/api/impatient",
    service: "registry-svc",
    upstream: "/things",
    timeoutMs: 500,
  },
  {
    method: "POST",
    path: "/api/gifts",
    service: "registry-svc",
    upstream: "/gifts",
    anonymous: true,
    clientNetwork: true,
  },
  {
    method: "POST",
    path: "/api/hooks",
    service: "registry-svc",
    upstream: "/hooks",
    webhook: ["x-signature"],
  },
  {
    method: "POST",
    path: "/api/session",
    service: "registry-svc",
    upstream: "/session",
    session: true,
  },
  {
    method: "POST",
    path: "/api/reveal/:token",
    service: "registry-svc",
    upstream: "/reveal/:token",
    secret: true,
  },
  {
    method: "POST",
    path: "/api/links",
    service: "registry-svc",
    upstream: "/links",
    session: true,
    perAddress: { burst: 2, perSecond: 0.01 },
  },
];

export interface TestGateway {
  app: App;
  auth: TestAuth;
  pool: Pool;
  limiter: RateLimiter;
  upstream: Upstream;
  lines: string[];
  close(): Promise<void>;
}

export async function startGateway(
  pgUrl: string,
  redisUrl: string,
  options: { limits?: typeof LIMITS; trustedProxies?: string[] } = {},
): Promise<TestGateway> {
  const url = await createTestDatabase(pgUrl, "api_gateway");
  await migrate({ url, sets: [idempotencyMigrations] });
  const pool = createPool({ url, applicationName: "gateway-test", max: 30 });
  const auth = await createTestAuth();
  const upstream = await startUpstream(auth);
  const lines: string[] = [];
  const logger = createLogger({
    service: "api-gateway",
    destination: { write: (line: string) => lines.push(line) },
  });
  const limiter = await createRateLimiter(redisUrl, logger);
  const privateKey = parsePrivateKey(auth.privateKeyOf("api-gateway"));
  const app = buildApp({
    version: "test",
    logger,
    pool,
    limiter,
    authenticate: auth.edge,
    contexts: createUserContexts({ privateKey }),
    tokens: createServiceTokens({ service: "api-gateway", privateKey }),
    upstreams: { "registry-svc": upstream.url },
    corsOrigins: ["http://localhost:5172"],
    routes: TEST_ROUTES,
    // Tests send far more than a person would.
    limits: options.limits ?? {
      ip: { burst: 100_000, perSecond: 1000 },
      principal: { burst: 100_000, perSecond: 1000 },
    },
    ...(options.trustedProxies === undefined ? {} : { trustedProxies: options.trustedProxies }),
  });
  return {
    app,
    auth,
    pool,
    limiter,
    upstream,
    lines,
    close: async () => {
      await app.close();
      limiter.close();
      upstream.close();
      await pool.end();
    },
  };
}
