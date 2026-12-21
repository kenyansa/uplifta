// The API of Know Your Beneficiary (§9): areas, census, enrollment, agents and
// decisions. No answer holds personal data, nor the tokens that stand for it.
import type { Access, Role } from "@uplifta/auth";
import { RAILS, payoutCountry, sha256Hex, uuidV7String, type Rail } from "@uplifta/contracts";
import { HttpProblem, principalOf, requireScope, type App } from "@uplifta/service";
import { z } from "zod";
import {
  activeInstrument,
  agentById,
  agents,
  decideAgent,
  isAgentKey,
  proposeAgent,
  registerNumber,
  type Agent,
  type Registering,
} from "./agents.ts";
import { duplicatesOf, requireLookedFor } from "./duplicates.ts";
import {
  changeRules,
  decideEligibility,
  decisionsAbout,
  ruleSet,
  ruleSets,
  type RuleSet,
} from "./eligibility.ts";
import { DECISIONS, decide, enroll, type Decision } from "./enrollment.ts";
import {
  STATUSES,
  beneficiaryById,
  listBeneficiaries,
  openReasons,
  type Beneficiary,
} from "./lifecycle.ts";
import { addArea, areas, countHousehold, isAreaCell, type Area } from "./places.ts";
import { programmeById } from "./programmes.ts";
import {
  OUTCOMES,
  backCheckById,
  backChecks,
  closeBackCheck,
  verificationQueue,
  verify,
  type BackCheck,
  type Verifying,
} from "./verification.ts";

const MANAGE: Access = { users: ["programme_manager"] };
const FIELD: Access = { users: ["field_officer"] };
/** States and reasons only, no personal data. Officers see how theirs are doing. */
const READ: Access = {
  users: ["field_officer", "verifier", "programme_manager", "risk_analyst", "auditor"],
};
/** Not for those who enroll: it would show them what is noticed. */
const REVIEW: Access = { users: ["verifier", "programme_manager", "risk_analyst", "auditor"] };
const AGENTS: Access = { users: ["admin", "programme_manager", "risk_analyst", "auditor"] };

const DECIDERS: Record<Decision, readonly Role[]> = {
  hold: ["verifier", "risk_analyst", "programme_manager"],
  release: ["verifier", "risk_analyst"],
  reject: ["verifier", "risk_analyst"],
  withdraw: ["verifier", "programme_manager"],
  approve: ["programme_manager"],
  graduate: ["programme_manager"],
  // Back to whoever enrolled them, to put a mistake right.
  return: ["verifier"],
};
const DECIDE: Access = { users: [...new Set(Object.values(DECIDERS).flat())] };

const byId = z.object({ id: uuidV7String });
const version = z.number().int().min(1);
const reason = z.string().trim().min(5).max(500);
const language = z.string().regex(/^[a-z]{2}$/, "expected a language such as sw");
const agentId = z.string().regex(/^[a-z0-9][a-z0-9-]{2,49}$/);
const fullName = z.string().trim().min(2).max(200);
/** As the vault takes it: `-0.0607,34.2881`. */
const place = z.string().min(3).max(50);
const consent = z.strictObject({
  language,
  method: z.enum(["signature", "audio"]),
  statement: z.string().trim().min(1).max(50),
  evidence_sha256: sha256Hex,
  given_at: z.iso.datetime(),
});
/** What `POST /programmes/:id/households` takes, and a phone's household record. */
export const householdBody = z.strictObject({
  household_id: uuidV7String,
  beneficiary_id: uuidV7String,
  full_name: fullName,
  language,
  gps: place,
  members: z.number().int().min(1).max(50),
  consent,
});
/** What `POST /programmes/:id/enrollments` takes, and a phone's enrollment record. */
export const enrollmentBody = z.strictObject({
  enrollment_id: uuidV7String,
  beneficiary_id: uuidV7String,
  full_name: fullName,
  national_id: z.string().min(5).max(40),
  date_of_birth: z.iso.date(),
  gps: place,
  language,
  consent: consent.optional(),
});

export const consentFrom = (given: z.output<typeof consent>) => {
  const givenAt = new Date(given.given_at);
  // A device's clock may be a little ahead.
  if (givenAt.getTime() > Date.now() + 3_600_000) {
    throw new HttpProblem(422, "consent_in_the_future");
  }
  return {
    language: given.language,
    method: given.method,
    statement: given.statement,
    evidenceSha256: given.evidence_sha256,
    givenAt,
  };
};

const areaView = z.object({
  area_id: z.string(),
  programme_id: z.string(),
  name: z.string(),
  cells: z.array(z.string()),
});
const showArea = (area: Area) => ({
  area_id: area.id,
  programme_id: area.programmeId,
  name: area.name,
  cells: area.cells,
});

const status = z.enum(STATUSES);
export const personView = z.object({
  beneficiary_id: z.string(),
  programme_id: z.string(),
  country: payoutCountry,
  status,
  held_from: status.nullable(),
  language: z.string(),
  in_census: z.boolean(),
  enrolled_by: z.string().nullable(),
  enrolled_at: z.string().nullable(),
  verified_by: z.string().nullable(),
  /** For the agent. It names them, and proves nothing. */
  registration_code: z.string().nullable(),
  version,
});
export const showPerson = (person: Beneficiary) => ({
  beneficiary_id: person.id,
  programme_id: person.programmeId,
  country: person.country,
  status: person.status,
  held_from: person.heldFrom,
  language: person.language,
  in_census: person.householdId !== null,
  enrolled_by: person.enrolledBy,
  enrolled_at: person.enrolledAt?.toISOString() ?? null,
  verified_by: person.verifiedBy,
  registration_code: person.registrationCode,
  version: person.version,
});

const agentView = z.object({
  agent_id: z.string(),
  country: payoutCountry,
  status: z.enum(["proposed", "approved", "suspended"]),
  proposed_by: z.string(),
  approved_by: z.string().nullable(),
  version,
});
const showAgent = (agent: Agent) => ({
  agent_id: agent.id,
  country: agent.country,
  status: agent.status,
  proposed_by: agent.proposedBy,
  approved_by: agent.approvedBy,
  version: agent.version,
});

const VERIFY: Access = { users: ["verifier"] };
const CALL: Access = { users: ["verifier", "risk_analyst"] };
const backCheckView = z.object({
  back_check_id: z.string(),
  beneficiary_id: z.string(),
  why: z.enum(["sample", "review"]),
  status: z.enum(["open", "confirmed", "not_confirmed"]),
  attempts: z.number().int(),
  version,
  created_at: z.string(),
});
const showBackCheck = (check: BackCheck) => ({
  back_check_id: check.id,
  beneficiary_id: check.beneficiaryId,
  why: check.why,
  status: check.status,
  attempts: check.attempts,
  version: check.version,
  created_at: check.createdAt.toISOString(),
});

const ruleSetView = z.object({
  programme_id: z.string(),
  version,
  rules: ruleSet,
  reason: z.string(),
  created_by: z.string(),
  created_at: z.string(),
});
const showRules = (set: RuleSet) => ({
  programme_id: set.programmeId,
  version: set.version,
  rules: set.rules,
  reason: set.reason,
  created_by: set.createdBy,
  created_at: set.createdAt.toISOString(),
});

export const AGENT_SIGNATURE = "x-uplifta-agent-signature";
const railName = z.enum(Object.keys(RAILS) as [Rail, ...Rail[]]);

export function kybRoutes(app: App, stores: Registering & Verifying): void {
  const { pool } = stores;

  app.post(
    "/programmes/:id/areas",
    {
      config: { access: MANAGE },
      schema: {
        params: byId,
        body: z.strictObject({
          area_id: uuidV7String,
          name: z.string().trim().min(3).max(100),
          cells: z
            .array(z.string().refine(isAreaCell, "expected an H3 cell of resolution 5 to 9"))
            .min(1)
            .max(1000),
        }),
        response: { 200: areaView, 201: areaView },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      const { area, created } = await addArea(
        pool,
        {
          id: request.body.area_id,
          programmeId: id,
          name: request.body.name,
          cells: request.body.cells,
        },
        { type: "user", id: principalOf(request).id },
      );
      return reply.code(created ? 201 : 200).send(showArea(area));
    },
  );

  app.get(
    "/programmes/:id/areas",
    {
      config: { access: READ },
      schema: { params: byId, response: { 200: z.object({ areas: z.array(areaView) }) } },
    },
    async (request) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      return { areas: (await areas(pool, id)).map(showArea) };
    },
  );

  app.post(
    "/programmes/:id/households",
    {
      config: { access: FIELD },
      schema: {
        params: byId,
        body: householdBody,
        response: { 200: personView, 201: personView },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      const { body } = request;
      const { beneficiary, created } = await countHousehold(
        stores,
        {
          id: body.household_id,
          programmeId: id,
          beneficiaryId: body.beneficiary_id,
          fullName: body.full_name,
          language: body.language,
          place: body.gps,
          members: body.members,
          consent: consentFrom(body.consent),
        },
        principalOf(request).id,
      );
      return reply.code(created ? 201 : 200).send(showPerson(beneficiary));
    },
  );

  app.post(
    "/programmes/:id/enrollments",
    {
      config: { access: FIELD },
      schema: {
        params: byId,
        body: enrollmentBody,
        response: { 200: personView, 201: personView },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      const { body } = request;
      const { beneficiary, created } = await enroll(
        stores,
        {
          id: body.enrollment_id,
          programmeId: id,
          beneficiaryId: body.beneficiary_id,
          fullName: body.full_name,
          nationalId: body.national_id,
          dateOfBirth: body.date_of_birth,
          place: body.gps,
          language: body.language,
          consent: body.consent && consentFrom(body.consent),
        },
        principalOf(request).id,
      );
      return reply.code(created ? 201 : 200).send(showPerson(beneficiary));
    },
  );

  app.get(
    "/programmes/:id/beneficiaries",
    {
      config: { access: READ },
      schema: {
        params: byId,
        querystring: z.strictObject({
          status: status.optional(),
          after: uuidV7String.optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: {
          200: z.object({ beneficiaries: z.array(personView), next: z.string().nullable() }),
        },
      },
    },
    async (request) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      const { status: wanted, after, limit } = request.query;
      const page = await listBeneficiaries(pool, id, { status: wanted, after, limit });
      return { beneficiaries: page.beneficiaries.map(showPerson), next: page.next };
    },
  );

  app.get(
    "/beneficiaries/:id",
    {
      config: { access: READ },
      schema: {
        params: byId,
        response: {
          200: personView.extend({
            /** What a person still has to look at. */
            review_reasons: z.array(z.object({ reason: z.string(), opened_at: z.string() })),
            payout: z
              .object({
                instrument_id: z.string(),
                rail: z.string(),
                agent_id: z.string(),
                registered_at: z.string(),
                name_check: z.string().nullable(),
                name_score: z.number().int().nullable(),
              })
              .nullable(),
          }),
        },
      },
    },
    async (request) => {
      const person = await beneficiaryById(pool, request.params.id);
      requireScope(request, person);
      const number = await activeInstrument(pool, person.id);
      return {
        ...showPerson(person),
        review_reasons: (await openReasons(pool, person.id)).map((open) => ({
          reason: open.reason,
          opened_at: open.openedAt.toISOString(),
        })),
        payout:
          number === undefined
            ? null
            : {
                instrument_id: number.id,
                rail: number.rail,
                agent_id: number.agentId,
                registered_at: number.createdAt.toISOString(),
                name_check: number.nameCheck,
                name_score: number.nameScore,
              },
      };
    },
  );

  app.get(
    "/beneficiaries/:id/duplicates",
    {
      config: { access: REVIEW },
      schema: {
        params: byId,
        response: {
          200: z.object({
            /** False until it was looked for; until then nobody can verify them. */
            looked: z.boolean(),
            duplicates: z.array(
              z.object({
                /** Maybe in another programme, which the caller may not be allowed to open. */
                beneficiary_id: z.string(),
                programme_id: z.string(),
                status,
                why: z.enum(["same_national_id", "same_number", "similar"]),
                score: z.number().int().nullable(),
                found_at: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const { id } = request.params;
      requireScope(request, await beneficiaryById(pool, id));
      const looked = await requireLookedFor(pool, id).then(
        () => true,
        (error: unknown) => {
          if (error instanceof HttpProblem) return false;
          throw error;
        },
      );
      return {
        looked,
        duplicates: (await duplicatesOf(pool, id)).map((found) => ({
          beneficiary_id: found.id,
          programme_id: found.programmeId,
          status: found.status,
          why: found.why,
          score: found.score,
          found_at: found.foundAt.toISOString(),
        })),
      };
    },
  );

  app.post(
    "/beneficiaries/:id/decisions",
    {
      config: { access: DECIDE },
      schema: {
        params: byId,
        body: z.strictObject({ decision: z.enum(DECISIONS), version, reason }),
        response: { 200: personView },
      },
    },
    async (request) => {
      const caller = principalOf(request);
      const { decision } = request.body;
      if (caller.type !== "user" || !caller.roles.some((role) => DECIDERS[decision].includes(role)))
        throw new HttpProblem(403, "forbidden");
      requireScope(request, await beneficiaryById(pool, request.params.id));
      return showPerson(await decide(pool, request.params.id, request.body, caller.id));
    },
  );

  app.get(
    "/programmes/:id/rule-sets",
    {
      config: { access: READ },
      schema: {
        params: byId,
        /** The one in use first. */
        response: { 200: z.object({ rule_sets: z.array(ruleSetView) }) },
      },
    },
    async (request) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      return { rule_sets: (await ruleSets(pool, id)).map(showRules) };
    },
  );

  app.post(
    "/programmes/:id/rule-sets",
    {
      config: { access: MANAGE },
      schema: {
        params: byId,
        /** `version` is the one in use, which these replace. */
        body: z.strictObject({ version, rules: ruleSet, reason }),
        response: { 201: ruleSetView },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      const made = await changeRules(pool, id, request.body, principalOf(request).id);
      return reply.code(201).send(showRules(made));
    },
  );

  // Decides about those who are verified, a page at a time.
  app.post(
    "/programmes/:id/eligibility",
    {
      config: { access: MANAGE },
      schema: {
        params: byId,
        body: z.strictObject({
          after: uuidV7String.optional(),
          limit: z.number().int().min(1).max(200).default(100),
        }),
        response: {
          200: z.object({
            eligible: z.number().int(),
            not_eligible: z.number().int(),
            next: z.string().nullable(),
          }),
        },
      },
    },
    async (request) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      const { after, limit } = request.body;
      const done = await decideEligibility(pool, id, { after, limit }, principalOf(request).id);
      return { eligible: done.eligible, not_eligible: done.notEligible, next: done.next };
    },
  );

  app.get(
    "/beneficiaries/:id/eligibility",
    {
      config: { access: READ },
      schema: {
        params: byId,
        response: {
          200: z.object({
            /** The last first. */
            decisions: z.array(
              z.object({
                rule_set_version: version,
                eligible: z.boolean(),
                rules: z.array(
                  z.object({
                    rule: z.string(),
                    description: z.string(),
                    outcome: z.enum(["passed", "failed", "accepted"]),
                    found: z.union([z.boolean(), z.number()]).nullable(),
                  }),
                ),
                decided_by: z.string(),
                decided_at: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const { id } = request.params;
      requireScope(request, await beneficiaryById(pool, id));
      return {
        decisions: (await decisionsAbout(pool, id)).map((each) => ({
          rule_set_version: each.ruleSetVersion,
          eligible: each.eligible,
          rules: each.results,
          decided_by: each.decidedBy,
          decided_at: each.decidedAt.toISOString(),
        })),
      };
    },
  );

  app.get(
    "/programmes/:id/verifications",
    {
      config: { access: VERIFY },
      schema: {
        params: byId,
        querystring: z.strictObject({
          after: uuidV7String.optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: {
          200: z.object({ beneficiaries: z.array(personView), next: z.string().nullable() }),
        },
      },
    },
    async (request) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      const { after, limit } = request.query;
      const who = principalOf(request).id;
      const page = await verificationQueue(pool, id, who, { after, limit });
      return { beneficiaries: page.beneficiaries.map(showPerson), next: page.next };
    },
  );

  app.post(
    "/beneficiaries/:id/verify",
    {
      config: { access: VERIFY },
      schema: {
        params: byId,
        /** The number on their ID card, as the verifier reads it. */
        body: z.strictObject({ national_id: z.string().min(5).max(40), version }),
        /** Verified, or on hold with the reasons. */
        response: { 200: personView },
      },
    },
    async (request) => {
      const { id } = request.params;
      requireScope(request, await beneficiaryById(pool, id));
      const { national_id: nationalId, version: seen } = request.body;
      const by = principalOf(request).id;
      return showPerson(await verify(stores, id, { nationalId, version: seen }, by));
    },
  );

  // Not shown to whoever enrolled or verified them, so that nobody knows who is called.
  app.get(
    "/programmes/:id/back-checks",
    {
      config: { access: CALL },
      schema: {
        params: byId,
        querystring: z.strictObject({
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: { 200: z.object({ back_checks: z.array(backCheckView) }) },
      },
    },
    async (request) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      const found = await backChecks(pool, id, principalOf(request).id, request.query.limit);
      return { back_checks: found.map(showBackCheck) };
    },
  );

  app.post(
    "/back-checks/:id/results",
    {
      config: { access: CALL },
      schema: {
        params: byId,
        body: z.strictObject({ outcome: z.enum(OUTCOMES), version, reason }),
        response: { 200: backCheckView },
      },
    },
    async (request) => {
      const { id } = request.params;
      requireScope(request, await backCheckById(pool, id));
      return showBackCheck(await closeBackCheck(pool, id, request.body, principalOf(request).id));
    },
  );

  app.post(
    "/agents",
    {
      config: { access: { users: ["admin", "programme_manager"] } },
      schema: {
        body: z.strictObject({
          agent_id: agentId,
          country: payoutCountry,
          public_key: z.string().max(200).refine(isAgentKey, "expected an Ed25519 public key"),
        }),
        response: { 200: agentView, 201: agentView },
      },
    },
    async (request, reply) => {
      const { agent_id: id, country, public_key: publicKey } = request.body;
      requireScope(request, { country });
      const { agent, created } = await proposeAgent(
        pool,
        { id, country, publicKey },
        principalOf(request).id,
      );
      return reply.code(created ? 201 : 200).send(showAgent(agent));
    },
  );

  app.get(
    "/agents",
    {
      config: { access: AGENTS },
      schema: { response: { 200: z.object({ agents: z.array(agentView) }) } },
    },
    async (request) => {
      const { countries } = principalOf(request) as { countries: readonly string[] };
      const all = await agents(pool);
      return {
        agents: all
          .filter(({ country }) => countries.includes("*") || countries.includes(country))
          .map(showAgent),
      };
    },
  );

  app.post(
    "/agents/:id/decisions",
    {
      config: { access: { users: ["risk_analyst"] } },
      schema: {
        params: z.object({ id: agentId }),
        body: z.strictObject({ decision: z.enum(["approve", "suspend"]), version, reason }),
        response: { 200: agentView },
      },
    },
    async (request) => {
      const { id } = request.params;
      requireScope(request, { country: (await agentById(pool, id)).country });
      const { decision, ...rest } = request.body;
      const to = decision === "approve" ? "approved" : "suspended";
      return showAgent(await decideAgent(pool, id, { to, ...rest }, principalOf(request).id));
    },
  );

  // The only way in for a payout number. Who signed it counts, not who is signed in.
  app.post(
    "/payout-numbers",
    {
      config: { access: "public" },
      schema: {
        headers: z.object({ [AGENT_SIGNATURE]: z.string().regex(/^[A-Za-z0-9+/]{86}==$/) }),
        body: z.strictObject({
          registration_id: uuidV7String,
          agent_id: agentId,
          registration_code: z.string().regex(/^[A-Z2-9]{8}$/),
          rail: railName,
          number: z.string().min(5).max(40),
          bank_code: z
            .string()
            .regex(/^[A-Z0-9]{2,11}$/)
            .optional(),
        }),
        response: {
          200: z.object({ registration_id: z.string() }),
          201: z.object({ registration_id: z.string() }),
        },
      },
    },
    async (request, reply) => {
      const { body } = request;
      if ((RAILS[body.rail].pays === "account") !== (body.bank_code !== undefined)) {
        throw new HttpProblem(422, "wrong_bank_code", "Banks have a code, and only they do.");
      }
      const signature = request.headers[AGENT_SIGNATURE];
      const { instrument, created } = await registerNumber(stores, body, signature);
      return reply.code(created ? 201 : 200).send({ registration_id: instrument.id });
    },
  );
}
