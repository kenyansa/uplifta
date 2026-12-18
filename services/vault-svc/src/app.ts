import type { Access, Authenticate, Role, ServiceName } from "@uplifta/auth";
import { uuidV7String } from "@uplifta/contracts";
import type { Logger } from "@uplifta/logger";
import { HttpProblem, createApp, principalOf, type App } from "@uplifta/service";
import { z } from "zod";
import { COUNTRIES, KINDS, LOOKUP_KINDS, READERS } from "./fields.ts";
import { KeysUnavailable } from "./keys.ts";
import { compare, detokenise, lookUp, tokenise, type Vault } from "./tokens.ts";

export interface Dependencies extends Vault {
  version: string;
  logger: Logger;
  authenticate: Authenticate;
}

const unique = <T>(lists: readonly (readonly T[])[]) => [...new Set(lists.flat())];
/** Whoever may read some kind. Which kind is checked once the token is known. */
const READ: Access = {
  users: unique<Role>(KINDS.map((kind) => READERS[kind].users)),
  services: unique<ServiceName>(KINDS.map((kind) => READERS[kind].services)),
};
/** Only the registry collects personal data. */
const WRITE: Access = { services: ["registry-svc"] };

const country = z.enum(COUNTRIES);
const value = z.string().min(1).max(200);
const TOKEN = new RegExp(`^tok_(?:${KINDS.join("|")})_[0-9a-f]{32}$`);

async function withKeys<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof KeysUnavailable)) throw error;
    throw new HttpProblem(503, "keys_unavailable", error.message);
  }
}

export function buildApp({ version, logger, pool, keys, authenticate }: Dependencies): App {
  const app = createApp({
    service: "vault-svc",
    version,
    logger,
    authenticate,
    checks: { postgres: () => pool.query("SELECT 1"), vault: () => keys.newestVersion() },
  });
  const vault: Vault = { pool, keys };

  // Asked again with the same request_id, it gives the same tokens.
  app.post(
    "/tokens",
    {
      config: { access: WRITE },
      schema: {
        body: z.strictObject({
          request_id: uuidV7String,
          country,
          values: z
            .array(z.strictObject({ kind: z.enum(KINDS), value }))
            .min(1)
            .max(20),
        }),
        response: {
          201: z.object({ tokens: z.array(z.object({ kind: z.enum(KINDS), token: z.string() })) }),
        },
      },
    },
    async (request, reply) => {
      const { body } = request;
      const tokens = await withKeys(
        tokenise(vault, principalOf(request).id, {
          requestId: body.request_id,
          country: body.country,
          values: body.values,
        }),
      );
      return reply.code(201).send({
        tokens: body.values.map(({ kind }, n) => ({ kind, token: tokens[n] ?? "" })),
      });
    },
  );

  // A POST, because addresses end up in logs and a body does not.
  app.post(
    "/tokens/lookup",
    {
      config: { access: WRITE },
      schema: {
        body: z.strictObject({ kind: z.enum(LOOKUP_KINDS), country, value }),
        response: { 200: z.object({ tokens: z.array(z.string()) }) },
      },
    },
    async ({ body }) => ({ tokens: await withKeys(lookUp(vault, body)) }),
  );

  app.post(
    "/tokens/:token/compare",
    {
      config: { access: WRITE },
      schema: {
        params: z.object({ token: z.string().regex(TOKEN, "expected a vault token") }),
        body: z.strictObject({ value }),
        response: { 200: z.object({ score: z.number().int().min(0).max(100) }) },
      },
    },
    async (request) => ({
      score: await withKeys(
        compare(vault, principalOf(request).id, request.params.token, request.body.value),
      ),
    }),
  );

  app.post(
    "/tokens/:token/detokenise",
    {
      config: { access: READ },
      schema: {
        params: z.object({ token: z.string().regex(TOKEN, "expected a vault token") }),
        /** Staff say why. Services say for what: the payout or the message. */
        body: z.strictObject({ reason: z.string().trim().min(5).max(500) }),
        response: { 200: z.object({ kind: z.enum(KINDS), value: z.string() }) },
      },
    },
    async (request, reply) => {
      const { token } = request.params;
      const read = await withKeys(
        detokenise(vault, principalOf(request), token, request.body.reason),
      );
      return reply.header("cache-control", "no-store").send(read);
    },
  );

  return app;
}
