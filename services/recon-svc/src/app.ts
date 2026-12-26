import type { Access, Authenticate } from "@uplifta/auth";
import { moneyWire, uuidV7String, type Rail, RAILS } from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { recordAudit } from "@uplifta/audit-client";
import { withTransaction } from "@uplifta/db";
import { registerReconMetrics } from "./metrics.ts";
import { HttpProblem, createApp, principalOf, refuseAdmins, type App } from "@uplifta/service";
import { z } from "zod";
import {
  CASE_STATUSES,
  caseById,
  decideAdjustment,
  explainCase,
  listCases,
  proposeAdjustment,
  report,
  takeCase,
  type ReconCase,
} from "./cases.ts";
import { CASE_KINDS, matchDay } from "./match.ts";
import type { Ledger } from "./peers.ts";
import { ingest, type Statements } from "./statements.ts";

export interface Dependencies {
  version: string;
  logger: Logger;
  pool: Pool;
  authenticate: Authenticate;
  ledger: Ledger;
  statements: Statements;
}

/** Finance and auditors see; finance settles; only an approver moves money (D37). */
const READ: Access = { users: ["finance_maker", "finance_approver", "auditor"] };
const WORK: Access = { users: ["finance_maker", "finance_approver"] };
const PROPOSE: Access = { users: ["finance_maker"] };
const APPROVE: Access = { users: ["finance_approver"] };

const reason = z.string().trim().min(5).max(500);
const versionSeen = z.number().int().min(1);
const byId = z.object({ id: uuidV7String });
const railName = z.enum(Object.keys(RAILS) as [Rail, ...Rail[]]);

const adjustmentView = z.object({
  adjustment_id: z.string(),
  direction: z.enum(["loss", "gain"]),
  amount: moneyWire,
  reason: z.string(),
  proposed_by: z.string(),
  proposed_at: z.string(),
  status: z.enum(["proposed", "approved", "rejected"]),
  decided_by: z.string().nullable(),
  decided_at: z.string().nullable(),
  decision_reason: z.string().nullable(),
  entry_id: z.string().nullable(),
});
const caseView = z.object({
  case_id: z.string(),
  kind: z.enum(CASE_KINDS),
  rail: z.string(),
  day: z.string(),
  subject: z.string(),
  transfer_id: z.string().nullable(),
  reference: z.string().nullable(),
  rail_id: z.string().nullable(),
  amount: moneyWire,
  expected: moneyWire.nullable(),
  detail: z.string(),
  status: z.enum(CASE_STATUSES),
  owner: z.string().nullable(),
  due_at: z.string(),
  opened_at: z.string(),
  taken_at: z.string().nullable(),
  resolved_at: z.string().nullable(),
  resolution: z.enum(["explained", "adjusted"]).nullable(),
  reason: z.string().nullable(),
  version: z.number(),
  adjustments: z.array(adjustmentView),
});
const iso = (at: Date | null) => at?.toISOString() ?? null;
const showCase = (c: ReconCase) => ({
  case_id: c.id,
  kind: c.kind,
  rail: c.rail,
  day: c.day,
  subject: c.subject,
  transfer_id: c.transferId,
  reference: c.reference,
  rail_id: c.railId,
  amount: c.amount,
  expected: c.expected,
  detail: c.detail,
  status: c.status,
  owner: c.owner,
  due_at: c.dueAt.toISOString(),
  opened_at: c.openedAt.toISOString(),
  taken_at: iso(c.takenAt),
  resolved_at: iso(c.resolvedAt),
  resolution: c.resolution,
  reason: c.reason,
  version: c.version,
  adjustments: c.adjustments.map((a) => ({
    adjustment_id: a.id,
    direction: a.direction,
    amount: a.amount,
    reason: a.reason,
    proposed_by: a.proposedBy,
    proposed_at: a.proposedAt.toISOString(),
    status: a.status,
    decided_by: a.decidedBy,
    decided_at: iso(a.decidedAt),
    decision_reason: a.decisionReason,
    entry_id: a.entryId,
  })),
});

const userOf = (request: Parameters<typeof principalOf>[0]): string => {
  const who = principalOf(request);
  if (who.type !== "user") throw new HttpProblem(403, "forbidden");
  return who.id;
};

export function buildApp({
  version,
  logger,
  pool,
  authenticate,
  ledger,
  statements,
}: Dependencies): App {
  const app = createApp({
    service: "recon-svc",
    version,
    logger,
    authenticate,
    checks: { postgres: () => pool.query("SELECT 1") },
  });
  registerReconMetrics(app.metrics, pool);

  app.get(
    "/cases",
    {
      config: { access: READ },
      schema: {
        querystring: z.strictObject({
          status: z.enum([...CASE_STATUSES, "unresolved"]).optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: { 200: z.object({ cases: z.array(caseView) }) },
      },
    },
    async ({ query }) => ({
      cases: (
        await listCases(pool, {
          limit: query.limit,
          ...(query.status === undefined ? {} : { status: query.status }),
        })
      ).map(showCase),
    }),
  );

  app.get(
    "/cases/:id",
    { config: { access: READ }, schema: { params: byId, response: { 200: caseView } } },
    async ({ params }) => showCase(await caseById(pool, params.id)),
  );

  app.post(
    "/cases/:id/take",
    {
      config: { access: WORK },
      schema: {
        params: byId,
        body: z.strictObject({ version: versionSeen }),
        response: { 200: caseView },
      },
    },
    async (request) =>
      showCase(await takeCase(pool, request.params.id, userOf(request), request.body.version)),
  );

  app.post(
    "/cases/:id/explain",
    {
      config: { access: WORK },
      schema: {
        params: byId,
        body: z.strictObject({ reason, version: versionSeen }),
        response: { 200: caseView },
      },
    },
    async (request) =>
      showCase(await explainCase(pool, request.params.id, userOf(request), request.body)),
  );

  app.post(
    "/cases/:id/adjustments",
    {
      config: { access: PROPOSE },
      schema: {
        params: byId,
        body: z.strictObject({
          direction: z.enum(["loss", "gain"]),
          amount: moneyWire,
          reason,
          version: versionSeen,
        }),
        response: { 201: caseView },
      },
    },
    async (request, reply) => {
      refuseAdmins(principalOf(request));
      const found = await proposeAdjustment(pool, request.params.id, userOf(request), request.body);
      return reply.code(201).send(showCase(found));
    },
  );

  app.post(
    "/adjustments/:id/decisions",
    {
      config: { access: APPROVE },
      schema: {
        params: byId,
        body: z.strictObject({ decision: z.enum(["approve", "reject"]), reason }),
        response: { 200: caseView },
      },
    },
    async (request) => {
      refuseAdmins(principalOf(request));
      return showCase(
        await decideAdjustment(pool, ledger, request.params.id, userOf(request), request.body),
      );
    },
  );

  app.get(
    "/report",
    {
      config: { access: READ },
      schema: {
        querystring: z.strictObject({ days: z.coerce.number().int().min(1).max(366).default(30) }),
        response: {
          200: z.object({
            since: z.string(),
            rails: z.array(
              z.object({
                rail: z.string(),
                days: z.number(),
                items: z.number(),
                matched: z.number(),
              }),
            ),
            open: z.array(
              z.object({
                age: z.string(),
                kind: z.enum(CASE_KINDS),
                count: z.number(),
                overdue: z.number(),
              }),
            ),
            at_risk: z.array(moneyWire),
          }),
        },
      },
    },
    async ({ query }) => {
      const since = new Date(Date.now() - query.days * 86_400_000).toISOString().slice(0, 10);
      const found = await report(pool, since);
      return { since, rails: found.rails, open: found.open, at_risk: found.atRisk };
    },
  );

  // Reads a day's statement if need be, and matches it: as each night does.
  app.post(
    "/days/:rail/:day/match",
    {
      config: { access: WORK },
      schema: {
        params: z.object({ rail: railName, day: z.iso.date() }),
        response: {
          200: z.object({
            rail: z.string(),
            day: z.string(),
            items: z.number(),
            matched: z.number(),
            exceptions: z.number(),
            opened: z.number(),
          }),
        },
      },
    },
    async (request) => {
      const by = userOf(request);
      const { rail, day } = request.params;
      const parser = statements.parsers.get(rail);
      if (parser === undefined) throw new HttpProblem(404, "not_found");
      const bounds = parser.statementDay(day);
      if (bounds[1].getTime() > Date.now()) {
        throw new HttpProblem(409, "day_not_over", "A day is matched once it is over.");
      }
      await ingest(pool, statements, rail, day);
      const result = await matchDay(pool, rail, day, bounds);
      if (result === undefined) throw new HttpProblem(409, "no_statement");
      await withTransaction(pool, (client) =>
        recordAudit(client, {
          producer: "recon-svc",
          actor: { type: "user", id: by },
          action: "recon_day.matched",
          target: { type: "recon_day", id: `${rail}:${day}` },
          before: null,
          after: { items: result.items, matched: result.matched, exceptions: result.exceptions },
        }),
      );
      return result;
    },
  );

  return app;
}
