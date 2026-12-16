// Gifts become programme money (spec §2.1 step 3): from unallocated_donations
// to programme_fund, in US dollars, at the newest rate, whose id is recorded.
//
// A gift goes by itself where its donor left no choice: to the programme it
// names, or to the only programme of its country. Everything else waits for
// finance, also a country with two programmes: which one is not ours to guess.
import { setTimeout as sleep } from "node:timers/promises";
import { recordAudit } from "@uplifta/audit-client";
import { AllocationMadeV1, createEvent, uuidV7 } from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { eventTraceId, type Logger } from "@uplifta/logger";
import {
  convert,
  equals,
  isNegative,
  isZero,
  money,
  negate,
  subtract,
  sum,
  toMinorString,
  type CurrencyCode,
  type Money,
} from "@uplifta/money";
import { enqueue } from "@uplifta/outbox";
import { LEDGER, auditedBy, type Actor } from "./audit.ts";
import {
  FUND_CURRENCY,
  FX_CLEARING,
  FX_ROUNDING,
  openAccountsIn,
  programmeAccounts,
  programmeFund,
} from "./chart.ts";
import { LedgerError } from "./errors.ts";
import { latestRate } from "./fx.ts";
import { moveGift, takeGifts, type Part, type PayoutCountry } from "./gifts.ts";
import { postEntry, type Line } from "./posting.ts";

export interface Programme {
  id: string;
  country: PayoutCountry;
}

async function programmeById(db: Queryable, id: string): Promise<Programme | undefined> {
  const { rows } = await db.query<Programme>("SELECT id, country FROM programmes WHERE id = $1", [
    id,
  ]);
  return rows[0];
}

/** Opens a programme's accounts. Safe to repeat; its country is for good. */
export async function openProgramme(pool: Pool, programme: Programme, actor: Actor): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query(
      "INSERT INTO programmes (id, country) VALUES ($1, $2) ON CONFLICT DO NOTHING",
      [programme.id, programme.country],
    );
    const known = await programmeById(client, programme.id);
    if (known?.country !== programme.country) {
      throw new LedgerError(
        "programme_conflict",
        `Programme ${programme.id} is already open for another country.`,
      );
    }
    await openAccountsIn(client, programmeAccounts(programme.id), actor);
  });
}

export interface Allocation {
  id: string;
  programmeId: string;
  amount: Money;
  /** What the fund received. */
  fundAmount: Money;
  fxRateId: string | null;
  reason: string | null;
  createdAt: Date;
}

interface Row {
  id: string;
  programme_id: string;
  currency: CurrencyCode;
  amount: bigint;
  fund_amount: bigint;
  fx_rate_id: string | null;
  reason: string | null;
  created_at: Date;
}

async function allocationById(db: Queryable, id: string): Promise<Allocation | undefined> {
  const { rows } = await db.query<Row>("SELECT * FROM allocations WHERE id = $1", [id]);
  const [row] = rows;
  return (
    row && {
      id: row.id,
      programmeId: row.programme_id,
      amount: money(row.amount, row.currency),
      fundAmount: money(row.fund_amount, FUND_CURRENCY),
      fxRateId: row.fx_rate_id,
      reason: row.reason,
      createdAt: row.created_at,
    }
  );
}

/**
 * Books the gifts' parts, whose rows the caller has locked, to one programme.
 *
 * Each gift is worth its own conversion, so a donor is told the same whether
 * it was allocated alone or among others. The total is converted once, and
 * the cents by which the two differ go to fx_rounding (§5.1).
 */
async function book(
  db: Queryable,
  id: string,
  programme: Programme,
  gifts: readonly Part[],
  reason: string | null,
  actor: Actor,
): Promise<Allocation> {
  const [first] = gifts;
  if (first === undefined) throw new Error(`allocation ${id} has no gifts`);
  const { currency } = first.amount;
  const total = sum(
    gifts.map((gift) => gift.amount),
    currency,
  );
  const rate =
    currency === FUND_CURRENCY ? undefined : await latestRate(db, currency, FUND_CURRENCY);
  if (rate === undefined && currency !== FUND_CURRENCY) {
    throw new LedgerError("unknown_fx_rate", `There is no rate from ${currency}.`);
  }
  const inFund = (amount: Money) => (rate === undefined ? amount : convert(amount, rate).converted);
  const parts = gifts.map((gift) => ({ ...gift, fundAmount: inFund(gift.amount) }));
  const received = sum(
    parts.map((part) => part.fundAmount),
    FUND_CURRENCY,
  );
  const worth = inFund(total);
  if (isZero(received) || isZero(worth)) {
    throw new LedgerError("amount_too_small", "That is worth less than a cent.");
  }

  const rounding = subtract(worth, received);
  const unallocated = `unallocated_donations:${currency}`;
  const toFund: Line = { account: programmeFund(programme.id), side: "credit", amount: received };
  const lines: Line[] =
    rate === undefined
      ? [{ account: unallocated, side: "debit", amount: total }, toFund]
      : [
          { account: unallocated, side: "debit", amount: total },
          { account: FX_CLEARING, side: "credit", amount: total },
          { account: FX_CLEARING, side: "debit", amount: worth },
          toFund,
          ...(isZero(rounding)
            ? []
            : [
                isNegative(rounding)
                  ? ({ account: FX_ROUNDING, side: "debit", amount: negate(rounding) } as const)
                  : ({ account: FX_ROUNDING, side: "credit", amount: rounding } as const),
              ]),
        ];
  const { entry } = await postEntry(
    db,
    {
      sourceType: "allocation",
      sourceId: id,
      postingKind: "allocated",
      fxRateId: rate?.id ?? null,
      lines,
    },
    actor,
  );

  await db.query(
    `INSERT INTO allocations (id, programme_id, currency, amount, fund_amount, fx_rate_id, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      programme.id,
      currency,
      toMinorString(total),
      toMinorString(received),
      rate?.id ?? null,
      reason,
    ],
  );
  for (const { donationId, amount, fundAmount } of parts) {
    await moveGift(db, {
      entryId: entry.id,
      donationId,
      change: negate(amount),
      allocation: { id, fundAmount },
    });
  }
  const allocation = await allocationById(db, id);
  if (allocation === undefined) throw new Error(`allocation ${id} is gone`);
  await enqueue(
    db,
    AllocationMadeV1,
    createEvent(AllocationMadeV1, {
      occurred_at: allocation.createdAt.toISOString(),
      producer: "ledger-svc",
      trace_id: eventTraceId(),
      aggregate_id: id,
      aggregate_version: 1,
      payload: {
        allocation_id: id,
        programme_id: programme.id,
        country: programme.country,
        amount: total,
        fund_amount: received,
        fx_rate_id: allocation.fxRateId,
        gifts: parts.map((part) => ({
          donation_id: part.donationId,
          amount: part.amount,
          fund_amount: part.fundAmount,
        })),
      },
    }),
  );
  await recordAudit(db, {
    ...auditedBy(actor),
    action: "allocation.made",
    target: { type: "allocation", id },
    before: null,
    after: { ...allocation, gifts: parts },
    ...(reason === null ? {} : { reason }),
  });
  return allocation;
}

export interface NewAllocation {
  /** Chosen by the caller, so that a repeated request allocates once. */
  id: string;
  programmeId: string;
  amount: Money;
  reason: string;
}

/** Finance allocates waiting money. The gifts' restrictions hold for them too. */
export const allocate = (
  pool: Pool,
  { id, programmeId, amount, reason }: NewAllocation,
  actor: Actor,
): Promise<{ allocation: Allocation; created: boolean }> =>
  withTransaction(pool, async (client) => {
    // Two requests with one id take turns, and the second finds the first's.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [id]);
    const earlier = await allocationById(client, id);
    if (earlier !== undefined) {
      const same =
        earlier.programmeId === programmeId &&
        earlier.amount.currency === amount.currency &&
        equals(earlier.amount, amount) &&
        earlier.reason === reason;
      if (!same) {
        throw new LedgerError(
          "posting_conflict",
          `Allocation ${id} was already made, differently.`,
        );
      }
      return { allocation: earlier, created: false };
    }
    const programme = await programmeById(client, programmeId);
    if (programme === undefined) {
      throw new LedgerError("programme_not_found", `There is no programme ${programmeId}.`);
    }
    const gifts = await takeGifts(client, programme, amount);
    return { allocation: await book(client, id, programme, gifts, reason, actor), created: true };
  });

/** The gifts that name a programme we know, or a country with exactly one. */
const DECIDED = `
  SELECT g.donation_id, g.currency, g.available, p.id AS programme_id, p.country
  FROM gifts g
  JOIN programmes p ON p.id = g.programme_id
    OR (p.country = g.country
        AND NOT EXISTS (SELECT FROM programmes o WHERE o.country = p.country AND o.id <> p.id))
  WHERE g.available > 0`;

/**
 * Allocates every gift whose restriction decides where it goes, one
 * transaction each, so that one that fails does not hold up the others.
 * Returns how many went.
 */
export async function allocateRestricted(pool: Pool, logger: Logger): Promise<number> {
  const { rows } = await pool.query<{ donation_id: string }>(
    `SELECT donation_id FROM (${DECIDED}) AS decided`,
  );
  let count = 0;
  for (const { donation_id } of rows) {
    try {
      await withTransaction(pool, async (client) => {
        // Another instance may be at it, or a refund may have been quicker.
        const { rows: locked } = await client.query<{
          currency: CurrencyCode;
          available: bigint;
          programme_id: string;
          country: PayoutCountry;
        }>(`${DECIDED} AND g.donation_id = $1 FOR UPDATE OF g SKIP LOCKED`, [donation_id]);
        const [gift] = locked;
        if (gift === undefined) return;
        await book(
          client,
          uuidV7(),
          { id: gift.programme_id, country: gift.country },
          [{ donationId: donation_id, amount: money(gift.available, gift.currency) }],
          null,
          LEDGER,
        );
        count++;
      });
    } catch (error) {
      // Less than a cent, left over from a refund. It stays where it is.
      if (error instanceof LedgerError && error.code === "amount_too_small") continue;
      logger.error({ err: error, donation_id }, "could not allocate a gift; will try again");
    }
  }
  return count;
}

/** Runs `allocateRestricted` every few seconds. `stop` waits for the round in hand. */
export function startAllocator(
  pool: Pool,
  logger: Logger,
  everyMs = 3000,
): { stop(): Promise<void> } {
  const stopping = new AbortController();
  const running = (async () => {
    while (!stopping.signal.aborted) {
      try {
        const count = await allocateRestricted(pool, logger);
        if (count > 0) logger.info({ count }, "restricted gifts allocated");
      } catch (error) {
        logger.error({ err: error }, "could not look for gifts to allocate");
      }
      await sleep(everyMs, undefined, { signal: stopping.signal }).catch(() => undefined);
    }
  })();
  return {
    async stop() {
      stopping.abort();
      await running;
    },
  };
}
