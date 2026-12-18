import { inScope, type Access, type Authenticate } from "@uplifta/auth";
import { moneyWire, payoutCountry, uuidV7String } from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { isPositive } from "@uplifta/money";
import { HttpProblem, createApp, principalOf, requireScope, type App } from "@uplifta/service";
import { Gauge } from "prom-client";
import { z } from "zod";
import {
  CASE_DECISIONS,
  CASE_STATUSES,
  FRAUD_LOSS_TARGET,
  caseById,
  caseScore,
  changeThresholds,
  countryOf,
  decideCase,
  fraudCases,
  fraudLoss,
  thresholdsOf,
  type FraudCase,
  type Thresholds,
} from "./cases.ts";
import { screenPayouts } from "./payouts.ts";
import { activeBlocks, decisions, liftBlock, screen } from "./screening.ts";

export interface Dependencies {
  version: string;
  logger: Logger;
  pool: Pool;
  authenticate: Authenticate;
}

const ASK: Access = { services: ["donation-svc"] };
const ASK_PAYOUTS: Access = { services: ["payout-svc"] };
const READ: Access = { users: ["risk_analyst", "auditor"] };
const LOSS: Access = {
  users: ["risk_analyst", "auditor", "programme_manager", "finance_approver"],
};
const DECIDE: Access = { users: ["risk_analyst"] };

/** As the keyed hashes of donation-svc look. An address or a number does not. */
const keyedHash = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, "expected a keyed hash")
  .nullable();
const outcome = z.enum(["allow", "verify", "block"]);
const stage = z.enum(["gift", "payment"]);

const byId = z.object({ id: uuidV7String });
const versionSeen = z.number().int().min(0);
const reason = z.string().trim().min(5).max(500);
const score = z.number().int().min(1).max(100);

const caseView = z.object({
  case_id: z.string(),
  programme_id: z.string(),
  country: payoutCountry,
  /** An officer by their user id, or a beneficiary. */
  subject: z.object({ type: z.enum(["officer", "beneficiary"]), id: z.string() }),
  status: z.enum(CASE_STATUSES),
  /** Null until somebody has found out. */
  fraud: z.boolean().nullable(),
  score: z.number().int(),
  /** Why it was opened: each signal, what it counts, and how many people it points to. */
  signals: z.array(
    z.object({ signal: z.string(), score: z.number().int(), people: z.number().int() }),
  ),
  people: z.array(z.object({ beneficiary_id: z.string(), fraud: z.boolean() })),
  analyst: z.string().nullable(),
  opened_at: z.string(),
  closed_at: z.string().nullable(),
  version: versionSeen,
});
const showCase = (found: FraudCase) => ({
  case_id: found.id,
  programme_id: found.programmeId,
  country: found.country,
  subject: { type: found.subjectType, id: found.subjectId },
  status: found.status,
  fraud: found.fraud,
  score: caseScore(found),
  signals: found.signals,
  people: found.people.map(({ id, fraud }) => ({ beneficiary_id: id, fraud })),
  analyst: found.analyst,
  opened_at: found.openedAt.toISOString(),
  closed_at: found.closedAt?.toISOString() ?? null,
  version: found.version,
});
const thresholdsView = z.object({ case_from: score, hold_from: score, version: versionSeen });
const showThresholds = ({ caseFrom, holdFrom, version: seen }: Thresholds) => ({
  case_from: caseFrom,
  hold_from: holdFrom,
  version: seen,
});

export function buildApp({ version, logger, pool, authenticate }: Dependencies): App {
  const app = createApp({
    service: "risk-svc",
    version,
    logger,
    authenticate,
    checks: { postgres: () => pool.query("SELECT 1") },
  });

  // Asked again with the same screening_id, it gives the same answer.
  app.post(
    "/screenings",
    {
      config: { access: ASK },
      schema: {
        body: z.strictObject({
          screening_id: uuidV7String,
          stage,
          donation_id: uuidV7String,
          donor_id: uuidV7String,
          method: z.enum(["card", "mpesa"]),
          amount: moneyWire.refine(isPositive, "must be more than zero"),
          network_hash: keyedHash,
          email_hash: keyedHash,
          instrument_hash: keyedHash,
          full_name: z.string().min(1).max(300).nullable(),
          late: z.boolean(),
          payment: z.enum(["paid", "declined"]).nullable(),
        }),
        response: { 200: z.object({ outcome, rules: z.array(z.string()) }) },
      },
    },
    async ({ body }) =>
      screen(pool, {
        id: body.screening_id,
        stage: body.stage,
        donationId: body.donation_id,
        donorId: body.donor_id,
        method: body.method,
        amount: body.amount,
        network: body.network_hash,
        email: body.email_hash,
        instrument: body.instrument_hash,
        fullName: body.full_name,
        late: body.late,
        payment: body.payment,
      }),
  );

  // Part of a payout batch. Whoever is held back is named, with the rules; the rest may be paid.
  app.post(
    "/payout-screenings",
    {
      config: { access: ASK_PAYOUTS },
      schema: {
        body: z.strictObject({
          screening_id: uuidV7String,
          batch_id: uuidV7String,
          programme_id: uuidV7String,
          amount: moneyWire.refine(isPositive, "must be more than zero"),
          payees: z
            .array(
              z.strictObject({
                transfer_id: uuidV7String,
                beneficiary_id: uuidV7String,
                number_changed_at: z.iso.datetime().nullable(),
              }),
            )
            .min(1)
            .max(1000),
        }),
        response: {
          200: z.object({
            held: z.array(z.object({ transfer_id: z.string(), rules: z.array(z.string()) })),
          }),
        },
      },
    },
    async ({ body }) => {
      const held = await screenPayouts(pool, {
        id: body.screening_id,
        batchId: body.batch_id,
        programmeId: body.programme_id,
        amount: body.amount,
        payees: body.payees.map((payee) => ({
          transferId: payee.transfer_id,
          beneficiaryId: payee.beneficiary_id,
          numberChangedAt:
            payee.number_changed_at === null ? null : new Date(payee.number_changed_at),
        })),
      });
      return { held: held.map(({ transferId, rules }) => ({ transfer_id: transferId, rules })) };
    },
  );

  app.get(
    "/decisions",
    {
      config: { access: READ },
      schema: {
        querystring: z.strictObject({
          outcome: outcome.optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: {
          200: z.object({
            decisions: z.array(
              z.object({
                screening_id: z.string(),
                donation_id: z.string(),
                stage,
                outcome,
                rules: z.array(z.string()),
                list_entry: z.string().nullable(),
                late: z.boolean(),
                created_at: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async ({ query }) => ({
      decisions: (await decisions(pool, query.outcome, query.limit)).map((past) => ({
        screening_id: past.id,
        donation_id: past.donationId,
        stage: past.stage,
        outcome: past.outcome,
        rules: past.rules,
        list_entry: past.listEntry,
        late: past.late,
        created_at: past.createdAt.toISOString(),
      })),
    }),
  );

  app.get(
    "/blocks",
    {
      config: { access: READ },
      schema: {
        response: {
          200: z.object({
            blocks: z.array(
              z.object({
                block_id: z.string(),
                /** The try that led to it. */
                screening_id: z.string(),
                donation_id: z.string(),
                created_at: z.string(),
                until: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async () => ({
      blocks: (await activeBlocks(pool)).map((block) => ({
        block_id: block.id,
        screening_id: block.screeningId,
        donation_id: block.donationId,
        created_at: block.createdAt.toISOString(),
        until: block.until.toISOString(),
      })),
    }),
  );

  app.post(
    "/blocks/:id/lift",
    {
      config: { access: DECIDE },
      schema: {
        params: z.object({ id: uuidV7String }),
        body: z.strictObject({ reason: z.string().trim().min(5).max(500) }),
        response: { 204: z.null() },
      },
    },
    async (request, reply) => {
      const { id } = request.params;
      if (!(await liftBlock(pool, id, principalOf(request).id, request.body.reason))) {
        throw new HttpProblem(404, "not_found");
      }
      return reply.code(204).send(null);
    },
  );

  app.get(
    "/cases",
    {
      config: { access: READ },
      schema: {
        querystring: z.strictObject({
          status: z.enum(CASE_STATUSES).optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: { 200: z.object({ cases: z.array(caseView) }) },
      },
    },
    async (request) => {
      const reader = principalOf(request);
      if (reader.type !== "user") throw new HttpProblem(403, "forbidden");
      const { status, limit } = request.query;
      return { cases: (await fraudCases(pool, status, limit, reader)).map(showCase) };
    },
  );

  app.get(
    "/cases/:id",
    { config: { access: READ }, schema: { params: byId, response: { 200: caseView } } },
    async (request) => {
      const found = await caseById(pool, request.params.id);
      requireScope(request, found);
      return showCase(found);
    },
  );

  app.post(
    "/cases/:id/decisions",
    {
      config: { access: DECIDE },
      schema: {
        params: byId,
        body: z.strictObject({
          decision: z.enum(CASE_DECISIONS),
          version: versionSeen,
          reason,
          /** Who was fraud. Only to confirm, and then at least one. */
          beneficiary_ids: z.array(uuidV7String).max(1000).default([]),
        }),
        response: { 200: caseView },
      },
    },
    async (request) => {
      const { id } = request.params;
      requireScope(request, await caseById(pool, id));
      const { beneficiary_ids: people, ...decision } = request.body;
      return showCase(await decideCase(pool, id, { ...decision, people }, principalOf(request).id));
    },
  );

  app.get(
    "/programmes/:id/thresholds",
    { config: { access: READ }, schema: { params: byId, response: { 200: thresholdsView } } },
    async (request) => {
      const { id } = request.params;
      requireScope(request, { country: await countryOf(pool, id), programmeId: id });
      return showThresholds(await thresholdsOf(pool, id));
    },
  );

  app.put(
    "/programmes/:id/thresholds",
    {
      config: { access: DECIDE },
      schema: {
        params: byId,
        /** `version` is the one they replace; 0 for the usual ones. */
        body: thresholdsView.extend({ reason }).strict(),
        response: { 200: thresholdsView },
      },
    },
    async (request) => {
      const { id } = request.params;
      requireScope(request, { country: await countryOf(pool, id), programmeId: id });
      const { body } = request;
      return showThresholds(
        await changeThresholds(
          pool,
          id,
          { caseFrom: body.case_from, holdFrom: body.hold_from, version: body.version },
          { by: principalOf(request).id, reason: body.reason },
        ),
      );
    },
  );

  app.get(
    "/fraud-loss",
    {
      config: { access: LOSS },
      schema: {
        response: {
          200: z.object({
            target: z.number(),
            programmes: z.array(
              z.object({
                programme_id: z.string(),
                paid: moneyWire,
                lost: moneyWire,
                rate: z.number(),
              }),
            ),
          }),
        },
      },
    },
    async (request) => {
      const reader = principalOf(request);
      return {
        target: FRAUD_LOSS_TARGET,
        programmes: (await fraudLoss(pool))
          .filter((each) => inScope(reader, each))
          .map(({ programmeId, paid, lost, rate }) => ({
            programme_id: programmeId,
            paid,
            lost,
            rate,
          })),
      };
    },
  );

  // A ratio, so that programmes in different currencies can be in one chart.
  new Gauge({
    name: "risk_fraud_loss_ratio",
    help: "Paid to people found to be fraud, of everything paid; the target is below 0.005",
    labelNames: ["programme_id"] as const,
    registers: [app.metrics],
    async collect() {
      this.reset();
      for (const { programmeId, rate } of await fraudLoss(pool)) {
        this.set({ programme_id: programmeId }, rate);
      }
    },
  });

  return app;
}
