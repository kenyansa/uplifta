// The ledger's HTTP API. Only services change the books, each through its own
// endpoints; finance and auditors read them.
import type { Access } from "@uplifta/auth";
import {
  accountCode,
  giftRestriction,
  ledgerLines,
  moneyWire,
  payoutCountry,
  uuidV7String,
} from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import { CURRENCY_CODES, isPositive, type CurrencyCode } from "@uplifta/money";
import { principalOf, type App } from "@uplifta/service";
import { z } from "zod";
import { getAccount, getStatement } from "./accounts.ts";
import { allocate, openProgramme } from "./allocations.ts";
import { programmeAccounts } from "./chart.ts";
import { LedgerError } from "./errors.ts";
import { release, reserve, settle } from "./funds.ts";
import { waitingGifts } from "./gifts.ts";
import { latestRate, rateById, type RateSnapshot } from "./fx.ts";
import { post, type Posted } from "./posting.ts";

const currencyCode = z.enum(CURRENCY_CODES as [CurrencyCode, ...CurrencyCode[]]);
const snakeCase = z.string().regex(/^[a-z][a-z_]*$/);
const positive = moneyWire.refine(isPositive, "must be more than zero");
const side = z.enum(["debit", "credit"]);
const rateId = z.string().min(1).max(100);
const moment = z.iso.datetime({ offset: true });

const posting = z.strictObject({
  source_type: snakeCase,
  source_id: z.string().min(1).max(200),
  posting_kind: snakeCase,
  fx_rate_id: rateId.nullable().default(null),
  lines: ledgerLines,
});

const entry = z.object({
  entry_id: z.string(),
  source_type: z.string(),
  source_id: z.string(),
  posting_kind: z.string(),
  fx_rate_id: z.string().nullable(),
  posted_at: z.string(),
  lines: z.array(z.object({ account: z.string(), side, amount: moneyWire })),
});

const allocation = z.object({
  allocation_id: z.string(),
  programme_id: z.string(),
  amount: moneyWire,
  fund_amount: moneyWire,
  fx_rate_id: z.string().nullable(),
  reason: z.string().nullable(),
  created_at: z.string(),
});

const account = z.object({
  code: z.string(),
  type: z.enum(["asset", "liability", "equity", "income", "expense"]),
  normal_side: side,
  balances: z.array(moneyWire),
});

const statement = z.object({
  account: z.string(),
  opening_balance: moneyWire,
  closing_balance: moneyWire,
  lines: z.array(
    z.object({
      entry_id: z.string(),
      line_no: z.number(),
      posted_at: z.string(),
      source_type: z.string(),
      source_id: z.string(),
      posting_kind: z.string(),
      side,
      amount: moneyWire,
      balance: moneyWire,
    }),
  ),
  next_cursor: z.string().nullable(),
});

const rate = z.object({
  rate_id: z.string(),
  from: currencyCode,
  to: currencyCode,
  /** 1 `from` = numerator / denominator `to`: whole numbers, as strings. */
  numerator: z.string(),
  denominator: z.string(),
  source: z.string(),
  as_of: z.string(),
});

const CURSOR = /^(.{36}):([1-9][0-9]{0,8})$/;
const cursor = z
  .string()
  .refine((value) => uuidV7String.safeParse(CURSOR.exec(value)?.[1]).success, "not a cursor")
  .transform((value) => {
    const [, entryId = "", lineNo = ""] = CURSOR.exec(value) ?? [];
    return { entryId, lineNo: Number(lineNo) };
  });

/** Corrections and bank movements. Gifts arrive as events, payouts through /funds. */
const POST_ENTRIES: Access = { services: ["recon-svc"] };
const MOVE_PAYOUT_FUNDS: Access = { services: ["payout-svc"] };
/**
 * Gifts to programmes. One person may do it: the money stays with us, the
 * donors' restrictions hold, and paying it out takes two (§5.4).
 */
const ALLOCATE: Access = { users: ["finance_maker", "finance_approver"] };
const READ_WAITING: Access = { users: ["finance_maker", "finance_approver", "auditor"] };
const OPEN_PROGRAMMES: Access = { services: ["registry-svc"] };
const READ_BOOKS: Access = {
  users: ["finance_maker", "finance_approver", "auditor"],
  services: ["payout-svc", "recon-svc"],
};
const READ_RATES: Access = {
  users: ["finance_maker", "finance_approver", "auditor"],
  services: ["payout-svc"],
};

/** 201 for a new entry, 200 when the posting had been booked before. */
const posted = { 200: entry, 201: entry };
const answer = ({ entry: e, created }: Posted) => ({
  status: created ? (201 as const) : (200 as const),
  body: {
    entry_id: e.id,
    source_type: e.sourceType,
    source_id: e.sourceId,
    posting_kind: e.postingKind,
    fx_rate_id: e.fxRateId,
    posted_at: e.postedAt.toISOString(),
    lines: [...e.lines],
  },
});

const rateBody = (snapshot: RateSnapshot) => ({
  rate_id: snapshot.id,
  from: snapshot.from,
  to: snapshot.to,
  numerator: snapshot.numerator.toString(),
  denominator: snapshot.denominator.toString(),
  source: snapshot.source,
  as_of: snapshot.asOf.toISOString(),
});

export function registerRoutes(app: App, pool: Pool): void {
  app.post(
    "/postings",
    { config: { access: POST_ENTRIES }, schema: { body: posting, response: posted } },
    async (request, reply) => {
      const { body } = request;
      // Reserved money moves only through /funds, which ends each attempt once.
      if (body.lines.some((line) => line.account.startsWith("payout_reserved:"))) {
        throw new LedgerError("reserved_account", "Use /funds to move reserved payout money.");
      }
      // And this one is always some donor's gift (gifts.ts).
      if (body.lines.some((line) => line.account.startsWith("unallocated_donations:"))) {
        throw new LedgerError("reserved_account", "Gifts are booked from events and /allocations.");
      }
      const { status, body: result } = answer(
        await post(
          pool,
          {
            sourceType: body.source_type,
            sourceId: body.source_id,
            postingKind: body.posting_kind,
            fxRateId: body.fx_rate_id,
            lines: body.lines,
          },
          principalOf(request),
        ),
      );
      return reply.code(status).send(result);
    },
  );

  app.post(
    "/funds/reserve",
    {
      config: { access: MOVE_PAYOUT_FUNDS },
      schema: {
        body: z.strictObject({
          reservation_id: uuidV7String,
          programme_id: uuidV7String,
          amount: positive,
        }),
        response: posted,
      },
    },
    async (request, reply) => {
      const { body } = request;
      const { status, body: result } = answer(
        await reserve(
          pool,
          {
            reservationId: body.reservation_id,
            programmeId: body.programme_id,
            amount: body.amount,
          },
          principalOf(request),
        ),
      );
      return reply.code(status).send(result);
    },
  );

  app.post(
    "/funds/release",
    {
      config: { access: MOVE_PAYOUT_FUNDS },
      schema: {
        body: z.strictObject({
          attempt_id: uuidV7String,
          programme_id: uuidV7String,
          amount: positive,
        }),
        response: posted,
      },
    },
    async (request, reply) => {
      const { body } = request;
      const { status, body: result } = answer(
        await release(
          pool,
          {
            attemptId: body.attempt_id,
            programmeId: body.programme_id,
            amount: body.amount,
          },
          principalOf(request),
        ),
      );
      return reply.code(status).send(result);
    },
  );

  app.post(
    "/funds/settle",
    {
      config: { access: MOVE_PAYOUT_FUNDS },
      schema: {
        body: z.strictObject({
          attempt_id: uuidV7String,
          programme_id: uuidV7String,
          reserved: positive,
          rail: z.string().regex(/^[a-z][a-z0-9-]{1,40}$/),
          paid: positive,
          fx_rate_id: rateId,
        }),
        response: posted,
      },
    },
    async (request, reply) => {
      const { body } = request;
      const { status, body: result } = answer(
        await settle(
          pool,
          {
            attemptId: body.attempt_id,
            programmeId: body.programme_id,
            reserved: body.reserved,
            rail: body.rail,
            paid: body.paid,
            fxRateId: body.fx_rate_id,
          },
          principalOf(request),
        ),
      );
      return reply.code(status).send(result);
    },
  );

  // Opening a programme's accounts. PUT: doing it twice is the same as once.
  app.put(
    "/programmes/:programme_id/accounts",
    {
      config: { access: OPEN_PROGRAMMES },
      schema: {
        params: z.object({ programme_id: uuidV7String }),
        body: z.strictObject({ country: payoutCountry }),
        response: { 200: z.object({ accounts: z.array(account) }) },
      },
    },
    async (request) => {
      const { programme_id: id } = request.params;
      await openProgramme(pool, { id, country: request.body.country }, principalOf(request));
      const specs = programmeAccounts(id);
      const accounts = await Promise.all(specs.map((spec) => getAccount(pool, spec.code)));
      return {
        accounts: accounts.map(({ normalSide, ...rest }) => ({ ...rest, normal_side: normalSide })),
      };
    },
  );

  app.post(
    "/allocations",
    {
      config: { access: ALLOCATE },
      schema: {
        body: z.strictObject({
          allocation_id: uuidV7String,
          programme_id: uuidV7String,
          amount: positive,
          reason: z.string().trim().min(5).max(500),
        }),
        response: { 200: allocation, 201: allocation },
      },
    },
    async (request, reply) => {
      const { body } = request;
      const { allocation: made, created } = await allocate(
        pool,
        {
          id: body.allocation_id,
          programmeId: body.programme_id,
          amount: body.amount,
          reason: body.reason,
        },
        principalOf(request),
      );
      return reply.code(created ? 201 : 200).send({
        allocation_id: made.id,
        programme_id: made.programmeId,
        amount: made.amount,
        fund_amount: made.fundAmount,
        fx_rate_id: made.fxRateId,
        reason: made.reason,
        created_at: made.createdAt.toISOString(),
      });
    },
  );

  // What waits for a decision, and where its donors allow it to go.
  app.get(
    "/allocations/waiting",
    {
      config: { access: READ_WAITING },
      schema: {
        response: {
          200: z.object({
            waiting: z.array(
              z.object({
                restriction: giftRestriction,
                amount: moneyWire,
                gifts: z.number(),
                oldest_at: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async () => ({
      waiting: (await waitingGifts(pool)).map(({ oldestAt, ...rest }) => ({
        ...rest,
        oldest_at: oldestAt.toISOString(),
      })),
    }),
  );

  const byCode = z.object({ code: accountCode });

  app.get(
    "/accounts/:code",
    { config: { access: READ_BOOKS }, schema: { params: byCode, response: { 200: account } } },
    async ({ params }) => {
      const { normalSide, ...rest } = await getAccount(pool, params.code);
      return { ...rest, normal_side: normalSide };
    },
  );

  app.get(
    "/accounts/:code/statement",
    {
      config: { access: READ_BOOKS },
      schema: {
        params: byCode,
        querystring: z.strictObject({
          currency: currencyCode,
          from: moment.optional(),
          to: moment.optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
          cursor: cursor.optional(),
        }),
        response: { 200: statement },
      },
    },
    async ({ params, query }) => {
      const result = await getStatement(pool, {
        code: params.code,
        currency: query.currency,
        from: query.from === undefined ? undefined : new Date(query.from),
        to: query.to === undefined ? undefined : new Date(query.to),
        limit: query.limit,
        cursor: query.cursor,
      });
      return {
        account: params.code,
        opening_balance: result.opening,
        closing_balance: result.closing,
        lines: result.lines.map((line) => ({
          entry_id: line.entryId,
          line_no: line.lineNo,
          posted_at: line.postedAt.toISOString(),
          source_type: line.sourceType,
          source_id: line.sourceId,
          posting_kind: line.postingKind,
          side: line.side,
          amount: line.amount,
          balance: line.balance,
        })),
        next_cursor:
          result.nextCursor && `${result.nextCursor.entryId}:${String(result.nextCursor.lineNo)}`,
      };
    },
  );

  app.get(
    "/fx-rates/latest",
    {
      config: { access: READ_RATES },
      schema: {
        querystring: z.strictObject({ from: currencyCode, to: currencyCode }),
        response: { 200: rate },
      },
    },
    async ({ query }) => {
      const found = await latestRate(pool, query.from, query.to);
      if (found === undefined) {
        throw new LedgerError("fx_rate_not_found", `No rate from ${query.from} to ${query.to}.`);
      }
      return rateBody(found);
    },
  );

  app.get(
    "/fx-rates/:rate_id",
    {
      config: { access: READ_RATES },
      schema: { params: z.object({ rate_id: rateId }), response: { 200: rate } },
    },
    async ({ params }) => {
      const found = await rateById(pool, params.rate_id);
      if (found === undefined) throw new LedgerError("fx_rate_not_found", "There is no such rate.");
      return rateBody(found);
    },
  );
}
