import type { Access, Authenticate, createDonorTokens } from "@uplifta/auth";
import { createApp, HttpProblem, type App } from "@uplifta/service";
import type { Logger } from "@uplifta/logger";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  SESSION_DAYS,
  endSession,
  renewSession,
  requestLink,
  startSession,
  type Engine,
  type Session,
} from "./sign-in.ts";

export interface Dependencies extends Engine {
  version: string;
  logger: Logger;
  authenticate: Authenticate;
  tokens: ReturnType<typeof createDonorTokens>;
}

const GATEWAY: Access = { services: ["api-gateway"] };

/** `__Secure-`: browsers take it only over HTTPS, or from this machine itself. */
export const COOKIE = "__Secure-uplifta-donor";
/** The only paths it is sent to, as the browser sees them. */
const ATTRIBUTES = "Path=/api/sign-in/session; HttpOnly; Secure; SameSite=Strict";
const CLEARED = `${COOKIE}=; Max-Age=0; ${ATTRIBUTES}`;

function secretIn(request: FastifyRequest): string | undefined {
  const pairs = (request.headers.cookie ?? "").split(";").map((pair) => pair.trim());
  const value = pairs.find((pair) => pair.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  return value === undefined || value === "" ? undefined : value;
}

const sessionBody = z.object({
  /** For the Authorization header, for five minutes. Keep it in memory only. */
  token: z.string(),
  email: z.string(),
});

/** A page of the website, never another site. */
const path = z
  .string()
  .max(300)
  .regex(/^\/(?![/\\])[A-Za-z0-9/?=&_.%-]*$/, "must be a path on the website");

export function buildApp(dependencies: Dependencies): App {
  const { version, logger, authenticate, tokens, ...engine } = dependencies;
  const app = createApp({
    service: "signin-svc",
    version,
    logger,
    authenticate,
    checks: { postgres: () => engine.pool.query("SELECT 1") },
  });

  const answer = async (reply: FastifyReply, { donor, secret }: Session) => {
    if (secret !== undefined) {
      const seconds = String(SESSION_DAYS * 24 * 3600);
      void reply.header("set-cookie", `${COOKIE}=${secret}; Max-Age=${seconds}; ${ATTRIBUTES}`);
    }
    return { token: await tokens.for(donor.id), email: donor.email };
  };

  app.post(
    "/links",
    {
      config: { access: GATEWAY },
      schema: {
        body: z.strictObject({ email: z.email().max(254), next: path.default("/giving") }),
        response: { 202: z.object({ sent: z.literal(true) }) },
      },
    },
    async (request, reply) => {
      let sent;
      try {
        sent = await requestLink(engine, request.body.email, request.body.next);
      } catch (error) {
        request.log.error({ err: error }, "could not send a sign-in link");
        throw new HttpProblem(503, "email_unavailable");
      }
      if (!sent) request.log.warn("too many sign-in links for one address");
      return reply.code(202).send({ sent: true });
    },
  );

  app.post(
    "/session",
    {
      config: { access: GATEWAY },
      schema: {
        body: z.strictObject({ link: z.string().min(1).max(100) }),
        response: { 200: sessionBody },
      },
    },
    async (request, reply) => {
      const session = await startSession(engine, request.body.link);
      if (session === undefined) {
        throw new HttpProblem(410, "link_not_valid", "This link was used already, or is too old.");
      }
      return answer(reply, session);
    },
  );

  // Not a 401 without a session: that is how every visitor starts.
  app.post(
    "/session/refresh",
    {
      config: { access: GATEWAY },
      schema: { response: { 200: sessionBody, 204: z.null() } },
    },
    async (request, reply) => {
      const secret = secretIn(request);
      const session = secret === undefined ? undefined : await renewSession(engine, secret);
      if (session !== undefined) return answer(reply, session);
      if (secret !== undefined) void reply.header("set-cookie", CLEARED);
      return reply.code(204).send(null);
    },
  );

  app.post(
    "/session/end",
    { config: { access: GATEWAY }, schema: { response: { 204: z.null() } } },
    async (request, reply) => {
      const secret = secretIn(request);
      if (secret !== undefined) await endSession(engine, secret);
      return reply.code(204).header("set-cookie", CLEARED).send(null);
    },
  );

  return app;
}
