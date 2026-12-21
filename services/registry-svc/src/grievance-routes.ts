// Grievances' routes (§9.2 KYB-7, ADR-0013). notify-svc asks who calls and
// files; staff take, hold and resolve. Which grievances somebody sees, and how
// much of each, is decided here, one grievance at a time (D41).
import type { Access, Role, UserPrincipal } from "@uplifta/auth";
import { inScope } from "@uplifta/auth";
import { grievanceKind, uuidV7String } from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import { HttpProblem, principalOf, type App } from "@uplifta/service";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import {
  MISCONDUCT,
  fileGrievance,
  findCaller,
  grievanceById,
  holdForGrievance,
  listGrievances,
  resolveGrievance,
  takeGrievance,
  type Grievance,
  type GrievanceKind,
} from "./grievances.ts";
import type { Vault } from "./vault.ts";

/** Who looks into grievances about payments and everything else but staff. */
const HANDLERS: readonly Role[] = ["verifier", "risk_analyst"];
/** Allegations against staff: nobody else, admins included (D41). */
const INTEGRITY: readonly Role[] = ["integrity_officer"];
/** Auditors see that a grievance exists, and of an allegation nothing more. */
const READ: Access = { users: [...HANDLERS, ...INTEGRITY, "auditor"] };
const HANDLE: Access = { users: [...HANDLERS, ...INTEGRITY] };
const NOTIFY: Access = { services: ["notify-svc"] };

const ALL_KINDS = grievanceKind.options;

type Sight = "full" | "existence" | "none";
/** How much of a grievance of this kind somebody may see. */
function sightOf(user: UserPrincipal, kind: GrievanceKind): Sight {
  const has = (roles: readonly Role[]) => user.roles.some((role) => roles.includes(role));
  if (kind === MISCONDUCT ? has(INTEGRITY) : has(HANDLERS)) return "full";
  return user.roles.includes("auditor") ? "existence" : "none";
}
function userOf(request: FastifyRequest): UserPrincipal {
  const caller = principalOf(request);
  if (caller.type !== "user") throw new HttpProblem(403, "forbidden");
  return caller;
}

const byId = z.object({ id: uuidV7String });
const version = z.number().int().min(1);
const reason = z.string().trim().min(5).max(500);
const phone = z.string().trim().min(7).max(20);

const grievanceView = z.object({
  grievance_id: z.string(),
  number: z.string(),
  channel: z.enum(["ussd", "sms"]),
  country: z.string(),
  kind: grievanceKind,
  status: z.enum(["open", "taken", "resolved"]),
  /** Null when it came from nobody's number, or the viewer may not know. */
  beneficiary_id: z.string().nullable(),
  /** What they said, behind the vault: read through the gateway with a reason. */
  words_token: z.string().nullable(),
  holding: z.boolean(),
  owner: z.string().nullable(),
  resolution: z.string().nullable(),
  resolved_by: z.string().nullable(),
  resolved_at: z.string().nullable(),
  filed_at: z.string(),
  version: z.number().int(),
  /** False for an auditor looking at an allegation: they see only that it exists. */
  complete: z.boolean(),
});
function show(grievance: Grievance, sight: Exclude<Sight, "none">) {
  const full = sight === "full";
  return {
    grievance_id: grievance.id,
    number: grievance.number,
    channel: grievance.channel,
    country: grievance.country,
    kind: grievance.kind,
    status: grievance.status,
    beneficiary_id: full ? grievance.beneficiaryId : null,
    words_token: full ? grievance.wordsToken : null,
    holding: grievance.holding,
    owner: full ? grievance.owner : null,
    resolution: full ? grievance.resolution : null,
    resolved_by: full ? grievance.resolvedBy : null,
    resolved_at: grievance.resolvedAt?.toISOString() ?? null,
    filed_at: grievance.filedAt.toISOString(),
    version: grievance.version,
    complete: full,
  };
}
/** Only those who may handle this one, where they work. Others learn nothing of it. */
const handledBy = (user: UserPrincipal) => (grievance: Grievance) => {
  if (sightOf(user, grievance.kind) !== "full" || !inScope(user, grievance)) {
    throw new HttpProblem(404, "grievance_not_found");
  }
};

export function grievanceRoutes(app: App, { pool, vault }: { pool: Pool; vault: Vault }): void {
  // Who calls: for the USSD menu. Nothing is kept of the number.
  app.post(
    "/callers",
    {
      config: { access: NOTIFY },
      schema: {
        body: z.strictObject({ phone }),
        response: {
          200: z.object({
            country: z.string(),
            beneficiary: z
              .object({ id: z.string(), status: z.string(), language: z.string() })
              .nullable(),
          }),
        },
      },
    },
    async (request, reply) => {
      const { country, beneficiary } = await findCaller(pool, vault, request.body.phone);
      return reply.header("cache-control", "no-store").send({
        country,
        beneficiary:
          beneficiary === undefined
            ? null
            : { id: beneficiary.id, status: beneficiary.status, language: beneficiary.language },
      });
    },
  );

  app.post(
    "/grievances",
    {
      config: { access: NOTIFY },
      schema: {
        body: z.strictObject({
          channel: z.enum(["ussd", "sms"]),
          source_id: z.string().min(1).max(100),
          phone,
          kind: grievanceKind,
          words: z.string().trim().min(1).max(480).nullable(),
        }),
        response: {
          200: z.object({ grievance_id: z.string(), number: z.string(), holding: z.boolean() }),
          201: z.object({ grievance_id: z.string(), number: z.string(), holding: z.boolean() }),
        },
      },
    },
    async (request, reply) => {
      const { channel, source_id: sourceId, phone: number, kind, words } = request.body;
      const { grievance, created } = await fileGrievance(pool, vault, {
        channel,
        sourceId,
        phone: number,
        kind,
        words,
      });
      return reply.code(created ? 201 : 200).send({
        grievance_id: grievance.id,
        number: grievance.number,
        holding: grievance.holding,
      });
    },
  );

  app.get(
    "/grievances",
    {
      config: { access: READ },
      schema: {
        querystring: z.object({
          status: z.enum(["open", "taken", "resolved"]).optional(),
          beneficiary_id: uuidV7String.optional(),
        }),
        response: { 200: z.object({ grievances: z.array(grievanceView) }) },
      },
    },
    async (request) => {
      const user = userOf(request);
      const kinds = ALL_KINDS.filter((kind) => sightOf(user, kind) !== "none");
      const found = await listGrievances(pool, {
        kinds,
        countries: user.countries.includes("*") ? "all" : user.countries,
        status: request.query.status,
        beneficiaryId: request.query.beneficiary_id,
      });
      // An auditor may not find out whom allegations concern by asking for one person's.
      const looked =
        request.query.beneficiary_id === undefined
          ? found
          : found.filter((grievance) => sightOf(user, grievance.kind) === "full");
      return {
        grievances: looked.map((grievance) => {
          const sight = sightOf(user, grievance.kind);
          return show(grievance, sight === "none" ? "existence" : sight);
        }),
      };
    },
  );

  app.get(
    "/grievances/:id",
    {
      config: { access: READ },
      schema: { params: byId, response: { 200: grievanceView } },
    },
    async (request) => {
      const user = userOf(request);
      const grievance = await grievanceById(pool, request.params.id);
      const sight = sightOf(user, grievance.kind);
      if (sight === "none" || !inScope(user, grievance)) {
        throw new HttpProblem(404, "grievance_not_found");
      }
      return show(grievance, sight);
    },
  );

  app.post(
    "/grievances/:id/take",
    {
      config: { access: HANDLE },
      schema: {
        params: byId,
        body: z.strictObject({ version }),
        response: { 200: grievanceView },
      },
    },
    async (request) => {
      const user = userOf(request);
      const { id } = request.params;
      const taken = await takeGrievance(pool, id, request.body.version, user.id, handledBy(user));
      return show(taken, "full");
    },
  );

  app.post(
    "/grievances/:id/hold",
    {
      config: { access: HANDLE },
      schema: {
        params: byId,
        body: z.strictObject({ version, reason }),
        response: { 200: grievanceView },
      },
    },
    async (request) => {
      const user = userOf(request);
      const { id } = request.params;
      return show(await holdForGrievance(pool, id, request.body, user.id, handledBy(user)), "full");
    },
  );

  app.post(
    "/grievances/:id/resolve",
    {
      config: { access: HANDLE },
      schema: {
        params: byId,
        body: z.strictObject({ version, resolution: reason }),
        response: { 200: grievanceView },
      },
    },
    async (request) => {
      const user = userOf(request);
      const { id } = request.params;
      return show(await resolveGrievance(pool, id, request.body, user.id, handledBy(user)), "full");
    },
  );
}
