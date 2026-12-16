import type { Access, Authenticate } from "@uplifta/auth";
import { moneyWire, uuidV7String } from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { isPositive } from "@uplifta/money";
import { HttpProblem, createApp, principalOf, type App } from "@uplifta/service";
import { z } from "zod";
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
const DECIDE: Access = { users: ["risk_analyst"] };

/** As the keyed hashes of donation-svc look. An address or a number does not. */
const keyedHash = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, "expected a keyed hash")
  .nullable();
const outcome = z.enum(["allow", "verify", "block"]);
const stage = z.enum(["gift", "payment"]);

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

  return app;
}
