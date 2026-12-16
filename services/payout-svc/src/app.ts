import {
  ALL,
  inScope,
  type Access,
  type Authenticate,
  type Principal,
  type UserPrincipal,
} from "@uplifta/auth";
import { moneyWire, payoutBatchStatus, payoutCountry, uuidV7String } from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { HttpProblem, createApp, principalOf, requireScope, type App } from "@uplifta/service";
import { z } from "zod";
import {
  approve,
  askForFundsAgain,
  batchById,
  batches,
  cancel,
  createBatch,
  transfers,
  type Batch,
} from "./batches.ts";
import { Refusal } from "./http.ts";
import type { Cycle, Ledger, Registry } from "./peers.ts";

export interface Dependencies {
  version: string;
  logger: Logger;
  pool: Pool;
  registry: Registry;
  ledger: Ledger;
  authenticate: Authenticate;
  /** Something can go on: look now instead of at the next round. */
  wake: () => void;
}

const MAKE: Access = { users: ["finance_maker"] };
const APPROVE: Access = { users: ["finance_approver"] };
const FINANCE: Access = { users: ["finance_maker", "finance_approver"] };
const READ: Access = {
  users: ["finance_maker", "finance_approver", "programme_manager", "risk_analyst", "auditor"],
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
  const { version, logger, pool, registry, ledger, authenticate, wake } = dependencies;
  const app = createApp({
    service: "payout-svc",
    version,
    logger,
    authenticate,
    checks: { postgres: () => pool.query("SELECT 1") },
  });
  const scopeOf = ({ country, programmeId }: Batch | Cycle) => ({ country, programmeId });

  // The caller picks the id, so a repeat makes nothing twice: 200 instead of 201.
  app.post(
    "/batches",
    {
      config: { access: MAKE },
      schema: {
        body: z.strictObject({ batch_id: uuidV7String, cycle_id: uuidV7String }),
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
      return { batches: found.filter((batch) => inScope(caller, scopeOf(batch))).map(show) };
    },
  );

  app.get(
    "/batches/:id",
    { config: { access: READ }, schema: { params: byId, response: { 200: view } } },
    async (request) => {
      const batch = await batchById(pool, request.params.id);
      requireScope(request, scopeOf(batch));
      return show(batch);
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
                status: z.string(),
                held_for: z.array(z.string()).nullable(),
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
          status: transfer.status,
          held_for: transfer.heldFor,
        })),
        next: found.length > limit ? (page.at(-1)?.id ?? null) : null,
      };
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
    { config: { access: FINANCE }, schema: { params: byId, response: { 200: view } } },
    async (request) => {
      const { id } = request.params;
      requireScope(request, scopeOf(await batchById(pool, id)));
      const actor = { type: "user", id: principalOf(request).id } as const;
      const batch = await askForFundsAgain(pool, id, actor);
      wake();
      return show(batch);
    },
  );

  return app;
}
