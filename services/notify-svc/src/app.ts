import type { Authenticate } from "@uplifta/auth";
import { uuidV7 } from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { createApp, HttpProblem, type App } from "@uplifta/service";
import { z } from "zod";
import type { Send } from "./emails.ts";
import { signInEmail } from "./templates.ts";

export interface Dependencies {
  version: string;
  logger: Logger;
  pool: Pool;
  siteUrl: string;
  send: Send;
  authenticate: Authenticate;
}

export function buildApp({
  version,
  logger,
  pool,
  siteUrl,
  send,
  authenticate,
}: Dependencies): App {
  const app = createApp({
    service: "notify-svc",
    version,
    logger,
    authenticate,
    checks: { postgres: () => pool.query("SELECT 1") },
  });
  const site = new URL(siteUrl).origin;

  // Sent at once and not kept: the link is a key to the donor's account.
  app.post(
    "/emails/sign-in",
    {
      config: { access: { services: ["signin-svc"] } },
      schema: {
        body: z.strictObject({
          email: z.email().max(254),
          link: z
            .url()
            .refine((link) => URL.parse(link)?.origin === site, "must lead to our website"),
        }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const { email, link } = request.body;
      try {
        await send(email, signInEmail(link), uuidV7());
      } catch (error) {
        request.log.error({ err: error }, "could not send a sign-in email");
        throw new HttpProblem(503, "email_unavailable");
      }
      return reply.code(204).send(null);
    },
  );

  return app;
}
