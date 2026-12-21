// The single way in from outside (spec §3, §5.2, §5.4).
import type { createUserContexts } from "@uplifta/auth";
import {
  ROLES,
  type Access,
  type Authenticate,
  type ServiceName,
  type createServiceTokens,
} from "@uplifta/auth";
import type { Pool } from "@uplifta/db";
import {
  createIdempotencyStore,
  isIdempotencyKey,
  type Begun,
  type StoredResponse,
} from "@uplifta/idempotency";
import type { Logger } from "@uplifta/logger";
import { HttpProblem, createApp, type App } from "@uplifta/service";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { setHeaders } from "./headers.ts";
import { forward, upstreamPath } from "./proxy.ts";
import { networkOf, type Limit, type RateLimiter } from "./rate-limit.ts";
import { ROUTES, type ProxyRoute } from "./routes.ts";

/** Longer than any route's timeout, so a request still running is never run again. */
export const LOCK_MS = 60_000;

/** An office or a village behind one address shares the first; a person has the second. */
export const LIMITS = {
  ip: { burst: 300, perSecond: 10 },
  principal: { burst: 120, perSecond: 4 },
} satisfies Record<string, Limit>;

export interface Dependencies {
  version: string;
  logger: Logger;
  pool: Pool;
  limiter: RateLimiter;
  /** Checks users' own tokens (`createEdgeAuthenticator`). */
  authenticate: Authenticate;
  contexts: ReturnType<typeof createUserContexts>;
  tokens: ReturnType<typeof createServiceTokens>;
  /** Where each service in `routes` listens. */
  upstreams: Partial<Record<ServiceName, string>>;
  corsOrigins: readonly string[];
  trustedProxies?: readonly string[];
  routes?: readonly ProxyRoute[];
  limits?: typeof LIMITS;
}

/** Not final: the same request, sent again, may end differently. */
const isFinal = (status: number) => status < 500 && ![408, 425, 429].includes(status);

export function buildApp(dependencies: Dependencies): App {
  const { version, logger, pool, limiter, authenticate, contexts, tokens, upstreams } =
    dependencies;
  const { routes = ROUTES, limits = LIMITS, trustedProxies } = dependencies;
  const origins = new Set(dependencies.corsOrigins);
  const store = createIdempotencyStore({ pool, lockMs: LOCK_MS });

  async function limit(reply: FastifyReply, name: string, rule: Limit): Promise<void> {
    const wait = await limiter.take(name, rule);
    if (wait === 0) return;
    void reply.header("retry-after", String(Math.ceil(wait / 1000)));
    throw new HttpProblem(429, "too_many_requests");
  }

  const app = createApp({
    service: "api-gateway",
    version,
    logger,
    authenticate,
    ...(trustedProxies === undefined ? {} : { trustedProxies }),
    checks: { postgres: () => pool.query("SELECT 1"), redis: () => limiter.ping() },
    beforeAccess: async (request, reply) => {
      if (setHeaders(request, reply, origins)) return reply;
      // Before the token is looked at, so guessing tokens is limited too.
      await limit(reply, `ip:${networkOf(request.ip)}`, limits.ip);
      return undefined;
    },
  });

  // Bodies are passed on byte for byte. Checking them is the service's job,
  // and a webhook's signature covers the exact bytes.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => {
    done(null, body);
  });

  for (const route of routes) {
    const baseUrl = upstreams[route.service];
    if (baseUrl === undefined) throw new Error(`no address for ${route.service}`);
    const changesThings = route.method !== "GET";
    const access: Access =
      route.webhook !== undefined || route.session === true
        ? "public"
        : route.anonymous === true
          ? "optional"
          : { users: ROLES };

    const send = async (request: FastifyRequest, path: string) => {
      const { principal } = request;
      const token =
        principal?.type === "user"
          ? await contexts.for(principal, route.service)
          : await tokens.for(route.service);
      return forward({ route, baseUrl, path, request, token });
    };

    app.route({
      method: route.method,
      url: route.path,
      config: { access },
      schema: { response: { default: z.unknown() } },
      // After the caller is checked: this limit is theirs wherever they call from.
      onRequest: async (request, reply) => {
        // The browser adds the session cookie by itself, also for a foreign
        // page. It never lets that page lie about where it is from (CSRF).
        if (route.session === true && !origins.has(request.headers.origin ?? "")) {
          throw new HttpProblem(403, "foreign_origin");
        }
        if (route.perAddress !== undefined) {
          await limit(reply, `ip:${route.path}:${networkOf(request.ip)}`, route.perAddress);
        }
        if (request.principal === null) return;
        await limit(reply, `user:${request.principal.id}`, limits.principal);
      },
      handler: async (request, reply) => {
        const path = upstreamPath(route, request);
        if (route.secret === true) {
          void reply.header("cache-control", "no-store");
          return answer(reply, await send(request, path));
        }
        if (!changesThings || route.webhook !== undefined || route.session === true)
          return answer(reply, await send(request, path));
        return once(request, reply, route.method, path, () => send(request, path));
      },
    });
  }

  /** Carries a request out once per Idempotency-Key (§5.2). */
  async function once(
    request: FastifyRequest,
    reply: FastifyReply,
    method: string,
    path: string,
    execute: () => Promise<StoredResponse>,
  ): Promise<FastifyReply> {
    const key = request.headers["idempotency-key"];
    if (typeof key !== "string" || !isIdempotencyKey(key)) {
      throw new HttpProblem(
        400,
        "idempotency_key_required",
        "Send an Idempotency-Key of 16 to 128 letters, digits, dots, colons, dashes or underscores, such as a UUID.",
      );
    }
    const { principal } = request;
    const body = (request.body as Buffer | null | undefined) ?? Buffer.alloc(0);
    let begun: Begun;
    try {
      begun = await store.begin({
        principal: principal === null ? "anonymous" : `user:${principal.id}`,
        key,
        parts: [method, path, body],
      });
    } catch (error) {
      // Without the store a repeat cannot be told from a first time: carry nothing out.
      request.log.error({ err: error }, "idempotency store is not answering");
      throw new HttpProblem(503, "try_again");
    }
    switch (begun.outcome) {
      case "mismatch":
        throw new HttpProblem(
          422,
          "idempotency_key_reused",
          "This Idempotency-Key was used for a different request.",
        );
      case "in_progress":
        void reply.header("retry-after", "1");
        throw new HttpProblem(409, "request_in_progress");
      case "replay":
        void reply.header("idempotency-replayed", "true");
        return answer(reply, begun.response);
      case "execute":
    }

    const { claim } = begun;
    // If this fails the lock still runs out by itself, and a repeat reaches the
    // service under the same key.
    const settle = async (work: Promise<unknown>) => {
      await work.catch((error: unknown) => {
        request.log.error({ err: error }, "could not save the outcome of a request");
      });
    };
    let response: StoredResponse;
    try {
      response = await execute();
    } catch (error) {
      await settle(store.release(claim));
      throw error;
    }
    await settle(isFinal(response.status) ? store.complete(claim, response) : store.release(claim));
    return answer(reply, response);
  }

  return app;
}

function answer(reply: FastifyReply, { status, headers, body }: StoredResponse): FastifyReply {
  return reply.code(status).headers(headers).send(Buffer.from(body));
}
