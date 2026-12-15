import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { trace } from "@opentelemetry/api";
import type { Access, Authenticate } from "@uplifta/auth";
import { uuidV7 } from "@uplifta/contracts";
import type { Logger } from "@uplifta/logger";
import {
  LogController,
  fastify,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import type { Registry } from "prom-client";
import { z } from "zod";
import { checkAccess } from "./access.ts";
import { registerMetrics } from "./metrics.ts";
import { handleError, routeOf, sendProblem } from "./problem.ts";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "./zod.ts";

/** Resolves when the dependency is usable; rejects when it is not. */
export type ReadinessCheck = () => Promise<unknown>;

export type App = FastifyInstance<
  Server,
  IncomingMessage,
  ServerResponse,
  Logger,
  ZodTypeProvider
> & {
  /** The Prometheus registry behind /metrics. */
  metrics: Registry;
  /** Who may call what, as declared: `POST /funds/reserve` and its rule. */
  access: ReadonlyMap<string, Access>;
};

export interface AppOptions {
  service: string;
  version: string;
  logger: Logger;
  /** What /ready verifies, by name: `{ postgres: () => pool.query("SELECT 1") }`. */
  checks: Record<string, ReadinessCheck>;
  /** Says who sent a token (`authenticatorFor`). Without it, every route must be public. */
  authenticate?: Authenticate;
  /**
   * Runs before a caller is checked, on every request but probes: for the
   * gateway's limits and headers. To answer the request itself, it sends the
   * reply and returns it.
   */
  beforeAccess?: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
  /** Addresses of proxies whose X-Forwarded-For is believed. Default none. */
  trustedProxies?: readonly string[];
  /** A check slower than this counts as failed. Default 2 s. */
  checkTimeoutMs?: number;
}

/** Probes and scrapes: left out of logs and traces. */
export const OPERATIONAL_PATHS: ReadonlySet<string> = new Set(["/health", "/ready", "/metrics"]);

/** Probes send no token. The gateway does not pass these paths on. */
const OPERATIONAL: { access: Access } = { access: "public" };

const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

class ServiceLogController extends LogController {
  // runService logs the start, once, with the URL as a field.
  override serverListening(): void {
    // Nothing to add.
  }

  // Fastify puts the raw URL in both of these: in the line, or in the error.
  override headersAlreadySent(_error: Error, request: FastifyRequest, reply: FastifyReply): void {
    warnSentTwice(request, reply);
  }
  override replyAlreadySent(_error: Error, request: FastifyRequest, reply: FastifyReply): void {
    warnSentTwice(request, reply);
  }
}

function warnSentTwice(request: FastifyRequest, reply: FastifyReply): void {
  reply.log.warn({ route: routeOf(request) }, "reply was already sent; missing `return reply`?");
}

async function passes(check: ReadinessCheck, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`no answer within ${String(timeoutMs)} ms`));
    }, timeoutMs);
  });
  try {
    await Promise.race([check(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A Fastify app with what every service needs: Zod validation both ways,
 * problem+json errors, authentication, request ids, logs and metrics by route
 * pattern, and /health, /ready and /metrics. Every route must declare its
 * responses, so a field the schema does not name is never sent by accident,
 * and who may call it (`config.access`), so none is left open by accident.
 */
export function createApp(options: AppOptions): App {
  const { service, version, logger, checks } = options;
  const checkTimeoutMs = options.checkTimeoutMs ?? 2000;
  let closing = false;

  const base = fastify({
    loggerInstance: logger,
    trustProxy: options.trustedProxies === undefined ? false : [...options.trustedProxies],
    // Requests are logged below, by route pattern instead of raw URL.
    logController: new ServiceLogController({
      disableRequestLogging: true,
      requestIdLogLabel: "request_id",
    }),
    genReqId: (request) => {
      const given = request.headers["x-request-id"];
      return typeof given === "string" && REQUEST_ID.test(given) ? given : uuidV7();
    },
  }).withTypeProvider<ZodTypeProvider>();
  base.setValidatorCompiler(validatorCompiler);
  base.setSerializerCompiler(serializerCompiler);
  base.setErrorHandler(handleError);
  base.setNotFoundHandler((request, reply) =>
    sendProblem(request, reply, { status: 404, code: "not_found" }),
  );

  const rules = new Map<string, Access>();
  base.decorate("access", rules);
  base.addHook("onRoute", (route) => {
    const methods = [route.method].flat().filter((m) => m !== "HEAD" && m !== "OPTIONS");
    if (methods.length > 0 && route.schema?.response === undefined) {
      throw new Error(`${methods.join(",")} ${route.url} must declare a response schema`);
    }
    const access = route.config?.access;
    if (methods.length > 0 && access === undefined) {
      throw new Error(`${methods.join(",")} ${route.url} must declare who may call it`);
    }
    if (access !== undefined && access !== "public" && options.authenticate === undefined) {
      throw new Error(`${methods.join(",")} ${route.url} needs createApp's authenticate`);
    }
    if (access !== undefined) {
      for (const method of methods) rules.set(`${method} ${route.url}`, access);
    }
  });
  base.addHook("onRequest", (request, reply, done) => {
    void reply.header("x-request-id", request.id);
    trace
      .getActiveSpan()
      ?.updateName(`${request.method} ${routeOf(request)}`)
      .setAttributes({ "http.route": routeOf(request), "uplifta.request_id": request.id });
    done();
  });
  const { beforeAccess } = options;
  if (beforeAccess !== undefined) {
    base.addHook("onRequest", async (request, reply) =>
      OPERATIONAL_PATHS.has(routeOf(request)) ? undefined : beforeAccess(request, reply),
    );
  }
  // Before the body is read: a caller who is refused learns nothing else.
  base.decorateRequest("principal", null);
  base.addHook("onRequest", (request, reply) => checkAccess(request, reply, options.authenticate));
  base.addHook("onResponse", (request, reply, done) => {
    const route = routeOf(request);
    if (!OPERATIONAL_PATHS.has(route)) {
      request.log.info(
        {
          method: request.method,
          route,
          status: reply.statusCode,
          duration_ms: Math.round(reply.elapsedTime),
          ...(request.principal === null ? {} : { principal_id: request.principal.id }),
        },
        "request completed",
      );
    }
    done();
  });
  base.addHook("preClose", (done) => {
    closing = true;
    done();
  });
  // Closing the server ends idle connections, but one busy at that moment
  // would stay open after its response, holding shutdown up until the client
  // hung up. Tell the client to close it.
  base.addHook("onSend", (_request, reply, payload, done) => {
    if (closing) void reply.header("connection", "close");
    done(null, payload);
  });

  const metrics = registerMetrics(base as unknown as FastifyInstance, service);
  base.decorate("metrics", metrics);

  // Liveness: the process can answer. Dependencies are /ready's business, so
  // a database outage does not get healthy processes restarted.
  base.get(
    "/health",
    {
      config: OPERATIONAL,
      schema: {
        response: {
          200: z.object({ status: z.literal("ok"), service: z.string(), version: z.string() }),
        },
      },
    },
    () => ({ status: "ok" as const, service, version }),
  );

  const readiness = z.object({
    status: z.enum(["ready", "not_ready"]),
    checks: z.record(z.string(), z.enum(["ok", "failed"])),
  });
  base.get(
    "/ready",
    { config: OPERATIONAL, schema: { response: { 200: readiness, 503: readiness } } },
    async (request, reply) => {
      const results = await Promise.all(
        Object.entries(checks).map(async ([name, check]) => {
          try {
            await passes(check, checkTimeoutMs);
            return [name, "ok"] as const;
          } catch (error) {
            request.log.warn({ err: error, check: name }, "readiness check failed");
            return [name, "failed"] as const;
          }
        }),
      );
      const ready = !closing && results.every(([, result]) => result === "ok");
      return reply
        .code(ready ? 200 : 503)
        .send({ status: ready ? "ready" : "not_ready", checks: Object.fromEntries(results) });
    },
  );

  base.get(
    "/metrics",
    { config: OPERATIONAL, schema: { response: { 200: z.string() } } },
    async (_request, reply) => {
      const text = await metrics.metrics();
      return reply.type(metrics.contentType).send(text);
    },
  );

  return base as unknown as App;
}
