import { STAFF_ROLES, inScope, type Access, type Authenticate } from "@uplifta/auth";
import { moneyWire, payoutCountry, uuidV7String } from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { isPositive, multiply } from "@uplifta/money";
import { HttpProblem, createApp, principalOf, requireScope, type App } from "@uplifta/service";
import { z } from "zod";
import { contact, countByStatus, countPayees, payee, payees, type Payee } from "./beneficiaries.ts";
import { kybRoutes } from "./kyb-routes.ts";
import { grievanceRoutes } from "./grievance-routes.ts";
import { registryRoutes } from "./registry-routes.ts";
import { syncRoutes } from "./sync-routes.ts";
import type { Ledger } from "./ledger.ts";
import { STATUSES } from "./lifecycle.ts";
import {
  TEMPLATES,
  announce,
  changeChecks,
  createCycle,
  createProgramme,
  cycleById,
  cycles,
  openAccounts,
  programmeById,
  programmes,
  type Cycle,
  type Programme,
  type Template,
} from "./programmes.ts";
import type { AccountNames, IdRegistry, SimSwaps } from "./checks.ts";
import type { Vault } from "./vault.ts";

export interface Dependencies {
  version: string;
  logger: Logger;
  pool: Pool;
  ledger: Ledger;
  vault: Vault;
  idRegistry: IdRegistry;
  accountNames: AccountNames;
  simSwaps: SimSwaps;
  sampled?: (percent: number) => boolean;
  authenticate: Authenticate;
}

const MANAGE: Access = { users: ["programme_manager"] };
/** No personal data in these: only names of programmes, amounts and counts. */
const READ: Access = { users: STAFF_ROLES, services: ["payout-svc"] };
const PAY: Access = { services: ["payout-svc"] };

const name = z.string().trim().min(3).max(100);
const template = z.enum(Object.keys(TEMPLATES) as [Template, ...Template[]]);
const byId = z.object({ id: uuidV7String });

const programmeView = z.object({
  programme_id: z.string(),
  name: z.string(),
  country: payoutCountry,
  currency: z.string(),
  /** False for a moment, until the ledger has opened its accounts. */
  ready: z.boolean(),
  template,
  back_check_percent: z.number().int(),
  min_name_score: z.number().int(),
  announced_at: z.string().nullable(),
  version: z.number().int(),
  created_at: z.string(),
});
const show = (programme: Programme) => ({
  programme_id: programme.id,
  name: programme.name,
  country: programme.country,
  currency: programme.currency,
  ready: programme.ready,
  template: programme.template,
  back_check_percent: programme.backCheckPercent,
  min_name_score: programme.minNameScore,
  announced_at: programme.announcedAt?.toISOString() ?? null,
  version: programme.version,
  created_at: programme.createdAt.toISOString(),
});

const cycleView = z.object({
  cycle_id: z.string(),
  programme_id: z.string(),
  name: z.string(),
  amount: moneyWire,
  pay_on: z.string(),
});
const showCycle = (cycle: Cycle) => ({
  cycle_id: cycle.id,
  programme_id: cycle.programmeId,
  name: cycle.name,
  amount: cycle.amount,
  pay_on: cycle.payOn,
});

const payeeView = z.object({
  beneficiary_id: z.string(),
  language: z.string(),
  instrument_id: z.string(),
  rail: z.string(),
  number_token: z.string(),
  bank_code: z.string().nullable(),
  number_changed_at: z.string().nullable(),
});
const showPayee = (payee: Payee) => ({
  beneficiary_id: payee.beneficiaryId,
  language: payee.language,
  instrument_id: payee.instrumentId,
  rail: payee.rail,
  number_token: payee.numberToken,
  bank_code: payee.bankCode,
  number_changed_at: payee.numberChangedAt?.toISOString() ?? null,
});

export function buildApp(dependencies: Dependencies): App {
  const { version, logger, pool, ledger, authenticate } = dependencies;
  const app = createApp({
    service: "registry-svc",
    version,
    logger,
    authenticate,
    checks: { postgres: () => pool.query("SELECT 1") },
  });

  // The caller picks the id, so a repeat makes nothing twice: 200 instead of 201.
  app.post(
    "/programmes",
    {
      config: { access: MANAGE },
      schema: {
        body: z.strictObject({
          programme_id: uuidV7String,
          name,
          country: payoutCountry,
          template: template.default("standard"),
        }),
        response: { 200: programmeView, 201: programmeView },
      },
    },
    async (request, reply) => {
      const { programme_id: id, country } = request.body;
      requireScope(request, { country, programmeId: id });
      const { created } = await createProgramme(
        pool,
        { id, name: request.body.name, country, template: request.body.template },
        { type: "user", id: principalOf(request).id },
      );
      // Now, if the ledger is up. If not, the job does it (server.ts).
      if (created) await openAccounts(pool, ledger, logger);
      return reply.code(created ? 201 : 200).send(show(await programmeById(pool, id)));
    },
  );

  app.get(
    "/programmes",
    {
      config: { access: READ },
      schema: { response: { 200: z.object({ programmes: z.array(programmeView) }) } },
    },
    async (request) => {
      const caller = principalOf(request);
      const all = await programmes(pool);
      return {
        programmes: all
          .filter(({ id, country }) => inScope(caller, { country, programmeId: id }))
          .map(show),
      };
    },
  );

  app.get(
    "/programmes/:id",
    {
      config: { access: READ },
      schema: {
        params: byId,
        response: {
          200: programmeView.extend({
            beneficiaries: z.partialRecord(z.enum(STATUSES), z.number().int()),
          }),
        },
      },
    },
    async (request) => {
      const { id } = request.params;
      const programme = await programmeById(pool, id);
      requireScope(request, { country: programme.country, programmeId: id });
      return { ...show(programme), beneficiaries: await countByStatus(pool, id) };
    },
  );

  app.post(
    "/programmes/:id/announce",
    {
      config: { access: MANAGE },
      schema: {
        params: byId,
        body: z.strictObject({ version: z.number().int().min(1) }),
        response: { 200: programmeView },
      },
    },
    async (request) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      const actor = { type: "user", id: principalOf(request).id } as const;
      return show(await announce(pool, id, request.body.version, actor));
    },
  );

  app.put(
    "/programmes/:id/checks",
    {
      config: { access: MANAGE },
      schema: {
        params: byId,
        body: z.strictObject({
          back_check_percent: z.number().int().min(1).max(100),
          min_name_score: z.number().int().min(70).max(100),
          version: z.number().int().min(1),
        }),
        response: { 200: programmeView },
      },
    },
    async (request) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      const { body } = request;
      const programme = await changeChecks(
        pool,
        id,
        {
          backCheckPercent: body.back_check_percent,
          minNameScore: body.min_name_score,
          version: body.version,
        },
        { type: "user", id: principalOf(request).id },
      );
      return show(programme);
    },
  );

  app.post(
    "/programmes/:id/cycles",
    {
      config: { access: MANAGE },
      schema: {
        params: byId,
        body: z.strictObject({
          cycle_id: uuidV7String,
          name,
          amount: moneyWire.refine(isPositive, "must be more than zero"),
          pay_on: z.iso.date(),
        }),
        response: { 200: cycleView, 201: cycleView },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      const { body } = request;
      const { cycle, created } = await createCycle(
        pool,
        {
          id: body.cycle_id,
          programmeId: id,
          name: body.name,
          amount: body.amount,
          payOn: body.pay_on,
        },
        { type: "user", id: principalOf(request).id },
      );
      return reply.code(created ? 201 : 200).send(showCycle(cycle));
    },
  );

  app.get(
    "/programmes/:id/cycles",
    {
      config: { access: READ },
      schema: {
        params: byId,
        response: { 200: z.object({ cycles: z.array(cycleView) }) },
      },
    },
    async (request) => {
      const { id } = request.params;
      const { country } = await programmeById(pool, id);
      requireScope(request, { country, programmeId: id });
      return { cycles: (await cycles(pool, id)).map(showCycle) };
    },
  );

  app.get(
    "/cycles/:id",
    {
      config: { access: READ },
      schema: {
        params: byId,
        response: {
          200: cycleView.extend({
            country: payoutCountry,
            /** As of now: who would be paid, and how much that is in all. */
            payees: z.number().int(),
            total: moneyWire,
          }),
        },
      },
    },
    async (request) => {
      const cycle = await cycleById(pool, request.params.id);
      requireScope(request, { country: cycle.country, programmeId: cycle.programmeId });
      const count = await countPayees(pool, cycle.id);
      return {
        ...showCycle(cycle),
        country: cycle.country,
        payees: count,
        total: multiply(cycle.amount, BigInt(count)),
      };
    },
  );

  app.get(
    "/cycles/:id/payees",
    {
      config: { access: PAY },
      schema: {
        params: byId,
        querystring: z.strictObject({
          after: uuidV7String.optional(),
          limit: z.coerce.number().int().min(1).max(5000).default(1000),
        }),
        response: {
          200: z.object({
            payees: z.array(payeeView),
            /** Send it as `after` for the next page; null on the last. */
            next: z.string().nullable(),
          }),
        },
      },
    },
    async ({ params, query }) => {
      await cycleById(pool, params.id);
      const page = await payees(pool, params.id, query.after, query.limit);
      return {
        payees: page.payees.map(showPayee),
        next: page.next,
      };
    },
  );

  // Asked again for each person just before they are paid.
  app.get(
    "/cycles/:id/payees/:beneficiary_id",
    {
      config: { access: PAY },
      schema: {
        params: byId.extend({ beneficiary_id: uuidV7String }),
        /** Null: they are not to be paid now. */
        response: { 200: z.object({ payee: payeeView.nullable() }) },
      },
    },
    async ({ params }) => {
      await cycleById(pool, params.id);
      const found = await payee(pool, params.id, params.beneficiary_id);
      return { payee: found && showPayee(found) };
    },
  );

  // For a message to them. The phone stays a token: only the vault opens it.
  app.get(
    "/beneficiaries/:id/contact",
    {
      config: { access: { services: ["notify-svc"] } },
      schema: {
        params: byId,
        response: {
          200: z.object({ language: z.string(), phone_token: z.string().nullable() }),
        },
      },
    },
    async ({ params }) => {
      const found = await contact(pool, params.id);
      if (found === undefined) throw new HttpProblem(404, "beneficiary_not_found");
      return { language: found.language, phone_token: found.phoneToken };
    },
  );

  kybRoutes(app, dependencies);
  syncRoutes(app, dependencies);
  registryRoutes(app, dependencies);
  grievanceRoutes(app, dependencies);
  return app;
}
