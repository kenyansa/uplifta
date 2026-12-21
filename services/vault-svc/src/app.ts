import type { Access, Authenticate, Role, ServiceName } from "@uplifta/auth";
import { uuidV7String } from "@uplifta/contracts";
import type { Logger } from "@uplifta/logger";
import { HttpProblem, createApp, principalOf, type App } from "@uplifta/service";
import { z } from "zod";
import { COUNTRIES, KINDS, LOOKUP_KINDS, READERS, TEXT_MAX } from "./fields.ts";
import {
  FILE_KINDS,
  PART_BYTES,
  fileStatus,
  putPart,
  readFile,
  samePhotos,
  startFile,
  type FileStatus,
} from "./files.ts";
import { perMinute } from "./guard.ts";
import { KeysUnavailable } from "./keys.ts";
import { findEqual, findSamePlace, findSimilar } from "./similar.ts";
import { compare, detokenise, lookUp, tokenise, type Vault } from "./tokens.ts";

export interface Dependencies extends Vault {
  version: string;
  logger: Logger;
  authenticate: Authenticate;
  /** How many comparisons and searches in a minute. */
  questionsPerMinute?: number;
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
const value = z.string().min(1).max(TEXT_MAX);
const TOKEN = new RegExp(`^tok_(?:${KINDS.join("|")})_[0-9a-f]{32}$`);
const fileToken = z.string().regex(/^tok_file_[0-9a-f]{32}$/, "expected a file's token");
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const fileView = z.object({
  token: z.string(),
  kind: z.enum(FILE_KINDS),
  size: z.number().int(),
  parts: z.number().int(),
  missing: z.array(z.number().int()),
  complete: z.boolean(),
});
const showFile = ({ token, kind, size, parts, missing, complete }: FileStatus) => ({
  token,
  kind,
  size,
  parts,
  missing,
  complete,
});

async function withKeys<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (!(error instanceof KeysUnavailable)) throw error;
    throw new HttpProblem(503, "keys_unavailable", error.message);
  }
}

export function buildApp(dependencies: Dependencies): App {
  const { version, logger, pool, keys, authenticate, questionsPerMinute = 1200 } = dependencies;
  const app = createApp({
    service: "vault-svc",
    version,
    logger,
    authenticate,
    checks: { postgres: () => pool.query("SELECT 1"), vault: () => keys.newestVersion() },
  });
  const vault: Vault = { pool, keys };
  const mayAsk = perMinute(questionsPerMinute);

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
    async (request) => {
      mayAsk();
      const { id } = principalOf(request);
      return {
        score: await withKeys(compare(vault, id, request.params.token, request.body.value)),
      };
    },
  );

  // Who else has this number? By token, so that no number has to be sent.
  app.post(
    "/tokens/:token/equal",
    {
      config: { access: WRITE },
      schema: {
        params: z.object({
          token: z
            .string()
            .regex(TOKEN)
            .regex(new RegExp(`^tok_(?:${LOOKUP_KINDS.join("|")})_`), "expected a number's token"),
        }),
        response: { 200: z.object({ tokens: z.array(z.string()) }) },
      },
    },
    async (request) => {
      mayAsk();
      return { tokens: await findEqual(pool, principalOf(request).id, request.params.token) };
    },
  );

  const placeToken = z.string().regex(/^tok_gps_[0-9a-f]{32}$/, "expected a place's token");
  app.post(
    "/places/same",
    {
      config: { access: WRITE },
      schema: {
        body: z.strictObject({
          location_token: placeToken,
          among: z.array(placeToken).max(500),
        }),
        response: { 200: z.object({ tokens: z.array(z.string()) }) },
      },
    },
    async (request) => {
      mayAsk();
      const { location_token: token, among } = request.body;
      return {
        tokens: await withKeys(findSamePlace(vault, principalOf(request).id, token, among)),
      };
    },
  );

  const nameToken = z.string().regex(/^tok_full_name_[0-9a-f]{32}$/, "expected a name's token");
  app.post(
    "/people/similar",
    {
      config: { access: WRITE },
      schema: {
        body: z.strictObject({
          /** Somebody whose name and birth date were stored together. */
          name_token: nameToken,
          /** Who lives around them. Others in the country are found here. */
          near: z.array(nameToken).max(1000).default([]),
        }),
        response: {
          200: z.object({
            similar: z.array(
              z.object({ name_token: z.string(), score: z.number().int().min(0).max(100) }),
            ),
            /** False: too many share a name and a birth year to look at all of them. */
            complete: z.boolean(),
          }),
        },
      },
    },
    async (request) => {
      mayAsk();
      const { name_token: token, near } = request.body;
      const found = await withKeys(findSimilar(vault, principalOf(request).id, token, near));
      return {
        similar: found.similar.map((each) => ({ name_token: each.token, score: each.score })),
        complete: found.complete,
      };
    },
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

  // A file is announced, then sent in parts of PART_BYTES (ADR-0010).
  app.post(
    "/files",
    {
      config: { access: WRITE },
      schema: {
        body: z.strictObject({
          request_id: uuidV7String,
          country,
          kind: z.enum(FILE_KINDS),
          content_type: z.string().regex(/^[a-z]+\/[a-z0-9.+-]+$/),
          size: z.number().int().min(1),
          sha256: z.string().regex(/^[0-9a-f]{64}$/),
        }),
        response: { 200: fileView, 201: fileView },
      },
    },
    async (request, reply) => {
      const { body } = request;
      const started = await withKeys(
        startFile(vault, principalOf(request).id, {
          requestId: body.request_id,
          country: body.country,
          kind: body.kind,
          contentType: body.content_type,
          size: body.size,
          sha256: body.sha256,
        }),
      );
      return reply.code(started.created ? 201 : 200).send(showFile(started));
    },
  );

  app.get(
    "/files/:token",
    {
      config: { access: WRITE },
      schema: { params: z.object({ token: fileToken }), response: { 200: fileView } },
    },
    async (request) =>
      showFile(await fileStatus(vault, principalOf(request).id, request.params.token)),
  );

  app.put(
    "/files/:token/parts/:n",
    {
      config: { access: WRITE },
      // A part, as base64, and the rest of the body.
      bodyLimit: Math.ceil((PART_BYTES * 4) / 3) + 1024,
      schema: {
        params: z.object({ token: fileToken, n: z.coerce.number().int().min(0).max(1000) }),
        body: z.strictObject({ data: z.string().min(4).regex(BASE64, "expected base64") }),
        response: { 200: fileView },
      },
    },
    async (request) => {
      const { token, n } = request.params;
      const bytes = Buffer.from(request.body.data, "base64");
      return showFile(await withKeys(putPart(vault, principalOf(request).id, token, n, bytes)));
    },
  );

  app.post(
    "/files/:token/read",
    {
      // Which kind whoever it is may read, `FILE_RULES` says.
      config: { access: { services: ["registry-svc"], users: ["verifier", "risk_analyst"] } },
      schema: {
        params: z.object({ token: fileToken }),
        body: z.strictObject({ reason: z.string().trim().min(5).max(500) }),
        response: {
          200: z.object({
            kind: z.enum(FILE_KINDS),
            content_type: z.string(),
            data: z.string(),
          }),
        },
      },
    },
    async (request, reply) => {
      const read = await withKeys(
        readFile(vault, principalOf(request), request.params.token, request.body.reason),
      );
      return reply.header("cache-control", "no-store").send({
        kind: read.kind,
        content_type: read.contentType,
        data: read.bytes.toString("base64"),
      });
    },
  );

  // Which photos of the country are this one again (§9.4). Tokens only.
  app.post(
    "/photos/same",
    {
      config: { access: WRITE },
      schema: {
        body: z.strictObject({ photo_token: fileToken }),
        response: { 200: z.object({ tokens: z.array(z.string()) }) },
      },
    },
    async (request) => {
      mayAsk();
      return {
        tokens: await samePhotos(vault, principalOf(request).id, request.body.photo_token),
      };
    },
  );

  return app;
}
