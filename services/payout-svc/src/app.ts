import {
  ALL,
  inScope,
  type Access,
  type Authenticate,
  type Principal,
  type UserPrincipal,
} from "@uplifta/auth";
import {
  RAILS,
  moneyWire,
  payoutBatchStatus,
  payoutCountry,
  payoutTransferStatus,
  uuidV7String,
  type Rail,
} from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import { registerPayoutMetrics } from "./metrics.ts";
import { money, type CurrencyCode } from "@uplifta/money";
import type { Logger } from "@uplifta/logger";
import { CallbackRefused, RailUnclear, type PayoutRail } from "@uplifta/rails";
import {
  HttpProblem,
  createApp,
  principalOf,
  requireScope,
  type App,
  type ReadinessCheck,
} from "@uplifta/service";
import { z } from "zod";
import {
  approve,
  askForFundsAgain,
  batchById,
  batches,
  cancel,
  createBatch,
  progressOf,
  transfers,
  type Batch,
} from "./batches.ts";
import { Refusal } from "./http.ts";
import type { Cycle, Ledger, Registry } from "./peers.ts";
import {
  OUTCOMES,
  attemptsOf,
  decide,
  propose,
  resolutionById,
  resolutionsOf,
  reviews,
  transferById,
  type PastAttempt,
  type Resolution,
} from "./reviews.ts";
import { activeStops, liftStop, stopById, stopPayouts, type Stop } from "./stops.ts";
import { hearFromRail, type Transfer } from "./transfers.ts";

export interface Dependencies {
  version: string;
  logger: Logger;
  pool: Pool;
  registry: Registry;
  ledger: Pick<Ledger, "latestRate">;
  authenticate: Authenticate;
  rails: ReadonlyMap<Rail, PayoutRail>;
  /** More to be ready for than the database: RabbitMQ and Redis. */
  checks?: Record<string, ReadinessCheck>;
  /** Something can go on: look now instead of at the next round. */
  wake: () => void;
}

const MAKE: Access = { users: ["finance_maker"] };
const APPROVE: Access = { users: ["finance_approver"] };
const FINANCE: Access = { users: ["finance_maker", "finance_approver"] };
const READ: Access = {
  users: ["finance_maker", "finance_approver", "programme_manager", "risk_analyst", "auditor"],
};

/** Stopping is the safe side, so many may. Only who approves payments lets them go on. */
const STOP: Access = {
  users: ["finance_maker", "finance_approver", "programme_manager", "risk_analyst", "admin"],
};
const SEE_STOPS: Access = { users: [...(STOP.users ?? []), "auditor"] };

const reason = z.string().trim().min(5).max(500);
const railName = z.enum(Object.keys(RAILS) as [Rail, ...Rail[]]);
const stopOf = { stop_id: uuidV7String, reason };
const newStop = z.discriminatedUnion("kind", [
  z.strictObject({
    ...stopOf,
    kind: z.literal("programme"),
    subject: uuidV7String,
  }),
  z.strictObject({
    ...stopOf,
    kind: z.literal("country"),
    subject: payoutCountry,
  }),
  z.strictObject({ ...stopOf, kind: z.literal("rail"), subject: railName }),
]);
const stopView = z.object({
  stop_id: z.string(),
  kind: z.enum(["programme", "country", "rail"]),
  subject: z.string(),
  reason: z.string(),
  stopped_by: z.string(),
  stopped_at: z.string(),
  lifted_by: z.string().nullable(),
  lifted_at: z.string().nullable(),
});
const showStop = (stop: Stop) => ({
  stop_id: stop.id,
  kind: stop.kind,
  subject: stop.subject,
  reason: stop.reason,
  stopped_by: stop.stoppedBy,
  stopped_at: stop.stoppedAt.toISOString(),
  lifted_by: stop.liftedBy,
  lifted_at: stop.liftedAt?.toISOString() ?? null,
});

const newResolution = z.discriminatedUnion("outcome", [
  z.strictObject({
    resolution_id: uuidV7String,
    reason,
    outcome: z.literal("paid"),
    /** The rail's own id of the payment, from its portal or statement. */
    rail_id: z.string().trim().min(1).max(100),
  }),
  z.strictObject({
    resolution_id: uuidV7String,
    reason,
    outcome: z.enum(["pay_again", "not_paid"]),
  }),
]);
const resolutionView = z.object({
  resolution_id: z.string(),
  transfer_id: z.string(),
  outcome: z.enum(OUTCOMES),
  rail_id: z.string().nullable(),
  reason: z.string(),
  proposed_by: z.string(),
  proposed_at: z.string(),
  decision: z.enum(["approved", "rejected"]).nullable(),
  decided_by: z.string().nullable(),
  decided_at: z.string().nullable(),
});
const showResolution = (resolution: Resolution) => ({
  resolution_id: resolution.id,
  transfer_id: resolution.transferId,
  outcome: resolution.outcome,
  rail_id: resolution.railId,
  reason: resolution.reason,
  proposed_by: resolution.proposedBy,
  proposed_at: resolution.proposedAt.toISOString(),
  decision: resolution.decision,
  decided_by: resolution.decidedBy,
  decided_at: resolution.decidedAt?.toISOString() ?? null,
});
const transferView = z.object({
  transfer_id: z.string(),
  batch_id: z.string(),
  programme_id: z.string(),
  country: payoutCountry,
  beneficiary_id: z.string(),
  rail: z.string(),
  amount: moneyWire,
  status: payoutTransferStatus,
  reason: z.string().nullable(),
  /** Why the ledger would not book it. The payment itself is not in doubt. */
  booking_problem: z.string().nullable(),
});
const showTransfer = (transfer: Transfer) => ({
  transfer_id: transfer.id,
  batch_id: transfer.batchId,
  programme_id: transfer.programmeId,
  country: transfer.country,
  beneficiary_id: transfer.beneficiaryId,
  rail: transfer.rail,
  amount: transfer.amount,
  status: transfer.status,
  reason: transfer.reason,
  booking_problem: transfer.bookingProblem,
});
const attemptView = z.object({
  attempt_id: z.string(),
  number: z.number(),
  /** What the rail knows it by: look for this in its portal. */
  reference: z.string(),
  status: z.string(),
  submitted_at: z.string().nullable(),
  ended_at: z.string().nullable(),
  rail_id: z.string().nullable(),
  failure_code: z.string().nullable(),
  /** How often the rail was asked what became of it. */
  asks: z.number(),
});
const showAttempt = (attempt: PastAttempt) => ({
  attempt_id: attempt.id,
  number: attempt.number,
  reference: attempt.reference,
  status: attempt.status,
  submitted_at: attempt.submittedAt?.toISOString() ?? null,
  ended_at: attempt.endedAt?.toISOString() ?? null,
  rail_id: attempt.railId,
  failure_code: attempt.failureCode,
  asks: attempt.asks,
});

/** Where somebody has to work to stop this. */
const reachOf = ({ kind, subject }: Pick<Stop, "kind" | "subject">) =>
  kind === "programme"
    ? { programmeId: subject }
    : {
        country: kind === "country" ? subject : RAILS[subject as Rail].country,
      };

const byId = z.object({ id: uuidV7String });
const view = z.object({
  batch_id: z.string(),
  programme_id: z.string(),
  cycle_id: z.string(),
  country: payoutCountry,
  status: payoutBatchStatus,
  /** Send it back to approve: it says which state of the batch you saw. */
  version: z.number().int(),
  /** What each beneficiary gets. */
  amount: moneyWire,
  pay_on: z.string(),
  created_by: z.string(),
  created_at: z.string(),
  /** Null until the batch is screened. */
  payable: z.number().int().nullable(),
  /** Not paid, because a risk rule applies. */
  held: z.number().int().nullable(),
  /** Not in this batch, because they are in another one of this cycle. */
  skipped: z.number().int(),
  total: moneyWire.nullable(),
  /** What it takes from the programme's fund, at this rate. */
  fund_total: moneyWire.nullable(),
  fx_rate_id: z.string(),
  approvals_needed: z.number().int().nullable(),
  approvals: z.array(z.object({ approver_id: z.string(), approved_at: z.string() })),
  /** Why the ledger would not give it money. */
  funding_problem: z.string().nullable(),
  cancelled_by: z.string().nullable(),
  cancel_reason: z.string().nullable(),
});
const show = (batch: Batch) => ({
  batch_id: batch.id,
  programme_id: batch.programmeId,
  cycle_id: batch.cycleId,
  country: batch.country,
  status: batch.status,
  version: batch.version,
  amount: batch.amount,
  pay_on: batch.payOn,
  created_by: batch.createdBy,
  created_at: batch.createdAt.toISOString(),
  payable: batch.payable,
  held: batch.held,
  skipped: batch.skipped,
  total: batch.total,
  fund_total: batch.fundTotal,
  fx_rate_id: batch.rate.id,
  approvals_needed: batch.approvalsNeeded,
  approvals: batch.approvals.map(({ approverId, approvedAt }) => ({
    approver_id: approverId,
    approved_at: approvedAt.toISOString(),
  })),
  funding_problem: batch.fundingProblem,
  cancelled_by: batch.cancelledBy,
  cancel_reason: batch.cancelReason,
});

const limitTo = (allowed: readonly string[]) => (allowed.includes(ALL) ? null : allowed);

/**
 * Admins run the platform and never approve payments (§5.4). The role alone
 * gets nobody in here; this refuses whoever was given both.
 */
function refuseAdmins(caller: Principal): void {
  if (caller.type === "user" && caller.roles.includes("admin")) {
    throw new HttpProblem(403, "admins_cannot_approve", "Admins cannot approve payments.");
  }
}

export function buildApp(dependencies: Dependencies): App {
  const { version, logger, pool, registry, ledger, authenticate, rails, wake } = dependencies;
  const app = createApp({
    service: "payout-svc",
    version,
    logger,
    authenticate,
    checks: { postgres: () => pool.query("SELECT 1"), ...dependencies.checks },
  });
  registerPayoutMetrics(app.metrics, pool);
  const scopeOf = ({ country, programmeId }: Batch | Cycle | Transfer) => ({
    country,
    programmeId,
  });

  // The caller picks the id, so a repeat makes nothing twice: 200 instead of 201.
  app.post(
    "/batches",
    {
      config: { access: MAKE },
      schema: {
        body: z.strictObject({
          batch_id: uuidV7String,
          cycle_id: uuidV7String,
        }),
        response: { 200: view, 201: view },
      },
    },
    async (request, reply) => {
      const { batch_id, cycle_id } = request.body;
      let cycle: Cycle;
      try {
        cycle = await registry.cycle(cycle_id);
      } catch (error) {
        if (error instanceof Refusal) throw new HttpProblem(404, error.code);
        throw error;
      }
      requireScope(request, scopeOf(cycle));
      const maker = principalOf(request).id;
      const { batch, created } = await createBatch({ pool, ledger }, batch_id, cycle, maker);
      wake();
      return reply.code(created ? 201 : 200).send(show(batch));
    },
  );

  app.get(
    "/batches",
    {
      config: { access: READ },
      schema: {
        querystring: z.strictObject({
          status: payoutBatchStatus.optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: { 200: z.object({ batches: z.array(view) }) },
      },
    },
    async (request) => {
      // READ lets only people in.
      const caller = principalOf(request) as UserPrincipal;
      const found = await batches(pool, {
        countries: limitTo(caller.countries),
        programmes: limitTo(caller.programmes),
        status: request.query.status ?? null,
        limit: request.query.limit,
      });
      return {
        batches: found.filter((batch) => inScope(caller, scopeOf(batch))).map(show),
      };
    },
  );

  app.get(
    "/batches/:id",
    {
      config: { access: READ },
      schema: {
        params: byId,
        response: {
          200: view.extend({
            /** How many of its payments are in each status. */
            progress: z.partialRecord(payoutTransferStatus, z.number().int()),
          }),
        },
      },
    },
    async (request) => {
      const batch = await batchById(pool, request.params.id);
      requireScope(request, scopeOf(batch));
      return { ...show(batch), progress: await progressOf(pool, batch.id) };
    },
  );

  app.get(
    "/batches/:id/transfers",
    {
      config: { access: READ },
      schema: {
        params: byId,
        querystring: z.strictObject({
          after: uuidV7String.optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        }),
        response: {
          200: z.object({
            transfers: z.array(
              z.object({
                transfer_id: z.string(),
                beneficiary_id: z.string(),
                rail: z.string(),
                status: payoutTransferStatus,
                held_for: z.array(z.string()).nullable(),
                /** Why it failed, or why a person must look at it. */
                reason: z.string().nullable(),
              }),
            ),
            /** Send it as `after` for the next page; null on the last. */
            next: z.string().nullable(),
          }),
        },
      },
    },
    async (request) => {
      const { id } = request.params;
      const { after, limit } = request.query;
      requireScope(request, scopeOf(await batchById(pool, id)));
      const found = await transfers(pool, id, after ?? null, limit + 1);
      const page = found.slice(0, limit);
      return {
        transfers: page.map((transfer) => ({
          transfer_id: transfer.id,
          beneficiary_id: transfer.beneficiaryId,
          rail: transfer.rail,
          status: payoutTransferStatus.parse(transfer.status),
          held_for: transfer.heldFor,
          reason: transfer.reason,
        })),
        next: found.length > limit ? (page.at(-1)?.id ?? null) : null,
      };
    },
  );

  // For the registry, which has the number from an agent and no way to a rail.
  // A POST, because addresses end up in logs and a body does not.
  app.post(
    "/account-names",
    {
      config: { access: { services: ["registry-svc"] } },
      schema: {
        body: z.union([
          z.strictObject({ rail: railName, phone: z.string().regex(/^\+\d{11,12}$/) }),
          z.strictObject({
            rail: railName,
            account: z.string().regex(/^[0-9A-Z]{5,34}$/),
            bank_code: z.string().regex(/^[A-Z0-9]{2,11}$/),
          }),
        ]),
        response: {
          200: z.object({
            /** `not_supported`: this rail does not tell whose account it is. */
            account: z.enum(["found", "not_found", "not_supported"]),
            name: z.string().nullable(),
          }),
        },
      },
    },
    async ({ body, log }, reply) => {
      const to =
        "phone" in body
          ? { phone: body.phone }
          : { account: body.account, bankCode: body.bank_code };
      if ("phone" in body !== (RAILS[body.rail].pays === "phone")) {
        throw new HttpProblem(400, "wrong_payee");
      }
      void reply.header("cache-control", "no-store");
      const rail = rails.get(body.rail);
      if (rail?.lookupAccountName === undefined) {
        return { account: "not_supported" as const, name: null };
      }
      try {
        const name = await rail.lookupAccountName(to);
        return { account: name === undefined ? "not_found" : "found", name: name ?? null } as const;
      } catch (error) {
        if (!(error instanceof RailUnclear)) throw error;
        log.warn({ err: error, rail: body.rail }, "could not look up a name");
        throw new HttpProblem(503, "rail_unavailable");
      }
    },
  );

  app.post(
    "/batches/:id/approve",
    {
      config: { access: APPROVE },
      schema: {
        params: byId,
        body: z.strictObject({ version: z.number().int().min(1) }),
        response: { 200: view },
      },
    },
    async (request) => {
      const { id } = request.params;
      const caller = principalOf(request);
      refuseAdmins(caller);
      requireScope(request, scopeOf(await batchById(pool, id)));
      const batch = await approve(pool, id, request.body.version, caller.id);
      wake();
      return show(batch);
    },
  );

  app.post(
    "/batches/:id/cancel",
    {
      config: { access: FINANCE },
      schema: {
        params: byId,
        body: z.strictObject({ reason: z.string().trim().min(5).max(500) }),
        response: { 200: view },
      },
    },
    async (request) => {
      const { id } = request.params;
      requireScope(request, scopeOf(await batchById(pool, id)));
      const actor = { type: "user", id: principalOf(request).id } as const;
      return show(await cancel(pool, id, request.body.reason, actor));
    },
  );

  app.post(
    "/batches/:id/fund",
    {
      config: { access: FINANCE },
      schema: { params: byId, response: { 200: view } },
    },
    async (request) => {
      const { id } = request.params;
      requireScope(request, scopeOf(await batchById(pool, id)));
      const actor = { type: "user", id: principalOf(request).id } as const;
      const batch = await askForFundsAgain(pool, id, actor);
      wake();
      return show(batch);
    },
  );

  // Payments that need a person (ADR-0005), the oldest first.
  app.get(
    "/reviews",
    {
      config: { access: READ },
      schema: {
        querystring: z.strictObject({
          after: uuidV7String.optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50),
        }),
        response: {
          200: z.object({
            transfers: z.array(transferView),
            next: z.string().nullable(),
          }),
        },
      },
    },
    async (request) => {
      const { after, limit } = request.query;
      // READ lets only people in.
      const caller = principalOf(request) as UserPrincipal;
      const found = await reviews(pool, {
        countries: limitTo(caller.countries),
        programmes: limitTo(caller.programmes),
        after: after ?? null,
        limit: limit + 1,
      });
      const page = found.slice(0, limit);
      return {
        transfers: page.map(showTransfer),
        next: found.length > limit ? (page.at(-1)?.id ?? null) : null,
      };
    },
  );

  app.get(
    "/transfers/:id",
    {
      config: { access: READ },
      schema: {
        params: byId,
        response: {
          200: transferView.extend({
            attempts: z.array(attemptView),
            resolutions: z.array(resolutionView),
          }),
        },
      },
    },
    async (request) => {
      const transfer = await transferById(pool, request.params.id);
      requireScope(request, scopeOf(transfer));
      return {
        ...showTransfer(transfer),
        attempts: (await attemptsOf(pool, transfer.id)).map(showAttempt),
        resolutions: (await resolutionsOf(pool, transfer.id)).map(showResolution),
      };
    },
  );

  app.post(
    "/transfers/:id/resolutions",
    {
      config: { access: FINANCE },
      schema: {
        params: byId,
        body: newResolution,
        response: { 200: resolutionView },
      },
    },
    async (request) => {
      const { body } = request;
      const caller = principalOf(request);
      refuseAdmins(caller);
      const transfer = await transferById(pool, request.params.id);
      requireScope(request, scopeOf(transfer));
      const wanted = {
        id: body.resolution_id,
        transferId: transfer.id,
        outcome: body.outcome,
        railId: body.outcome === "paid" ? body.rail_id : null,
        reason: body.reason,
      };
      return showResolution(await propose(pool, wanted, caller.id));
    },
  );

  for (const [path, decision, access] of [
    ["approve", "approved", APPROVE],
    ["reject", "rejected", FINANCE],
  ] as const) {
    app.post(
      `/resolutions/:id/${path}`,
      {
        config: { access },
        schema: { params: byId, response: { 200: resolutionView } },
      },
      async (request) => {
        const caller = principalOf(request);
        refuseAdmins(caller);
        const { id, transferId } = await resolutionById(pool, request.params.id);
        requireScope(request, scopeOf(await transferById(pool, transferId)));
        const decided = await decide(pool, id, decision, caller.id);
        wake();
        return showResolution(decided);
      },
    );
  }

  app.get(
    "/stops",
    {
      config: { access: SEE_STOPS },
      schema: { response: { 200: z.object({ stops: z.array(stopView) }) } },
    },
    async () => ({ stops: (await activeStops(pool)).map(showStop) }),
  );

  app.post(
    "/stops",
    {
      config: { access: STOP },
      schema: { body: newStop, response: { 200: stopView } },
    },
    async (request) => {
      const { stop_id: id, kind, subject, reason: why } = request.body;
      requireScope(request, reachOf({ kind, subject }));
      const by = principalOf(request).id;
      return showStop(await stopPayouts(pool, { id, kind, subject, reason: why }, by));
    },
  );

  app.post(
    "/stops/:id/lift",
    {
      config: { access: APPROVE },
      schema: {
        params: byId,
        body: z.strictObject({ reason }),
        response: { 200: stopView },
      },
    },
    async (request) => {
      const caller = principalOf(request);
      refuseAdmins(caller);
      const stop = await stopById(pool, request.params.id);
      requireScope(request, reachOf(stop));
      const lifted = await liftStop(pool, stop.id, request.body.reason, caller.id);
      wake();
      return showStop(lifted);
    },
  );

  // A day of a rail's statement, as the rail would write it, from what it told
  // us (D39): reconciliation's statement of a sandbox that gives none.
  app.get(
    "/statements/:rail/:day",
    {
      config: { access: { services: ["recon-svc"] } },
      schema: {
        params: z.object({ rail: railName, day: z.iso.date() }),
        response: { 200: z.string() },
      },
    },
    async (request, reply) => {
      const { rail, day } = request.params;
      const adapter = rails.get(rail);
      if (adapter === undefined) throw new HttpProblem(404, "not_found");
      const [from, to] = adapter.statementDay(day);
      const { rows } = await pool.query<{
        rail_id: string;
        reference: string;
        amount: bigint;
        currency: CurrencyCode;
        reported_at: Date;
      }>(
        `SELECT rail_id, reference, amount, currency, reported_at FROM rail_reports
          WHERE rail = $1 AND reported_at >= $2 AND reported_at < $3
          ORDER BY reported_at, rail_id`,
        [rail, from, to],
      );
      const lines = rows.map((row) => ({
        railId: row.rail_id,
        reference: row.reference,
        amount: money(row.amount, row.currency),
        at: row.reported_at,
      }));
      return reply.type("text/csv; charset=utf-8").send(adapter.writeStatement(lines));
    },
  );

  // Rails do not sign what they send: the secret in the address is the proof.
  app.route({
    method: ["POST", "PUT"],
    url: "/rail-callbacks/:rail/:kind/:reference/:secret",
    config: { access: "public" },
    schema: {
      params: z.object({
        rail: railName,
        kind: z.string(),
        reference: z.string(),
        secret: z.string(),
      }),
      body: z.unknown(),
      response: { 200: z.object({ received: z.literal(true) }) },
    },
    handler: async (request) => {
      const { rail, ...params } = request.params;
      const adapter = rails.get(rail);
      if (adapter === undefined) throw new HttpProblem(404, "not_found");
      let heard: ReturnType<PayoutRail["parseCallback"]>;
      try {
        heard = adapter.parseCallback({
          params,
          body: JSON.stringify(request.body),
        });
      } catch (error) {
        if (error instanceof CallbackRefused) {
          request.log.warn({ rail, why: error.message }, "refused a callback");
          throw new HttpProblem(404, "not_found");
        }
        if (!(error instanceof RailUnclear)) throw error;
        // Real, but it tells us nothing: the status query has to.
        request.log.warn({ rail, why: error.message }, "a callback that is not clear");
        return { received: true as const };
      }
      const { reference, status } = heard;
      if (!z.uuid().safeParse(reference).success) throw new HttpProblem(404, "not_found");
      if (!(await hearFromRail(pool, logger, { rail, reference }, status))) {
        request.log.warn({ rail }, "a callback about a payment we do not know");
        throw new HttpProblem(404, "not_found");
      }
      return { received: true as const };
    },
  });

  return app;
}
