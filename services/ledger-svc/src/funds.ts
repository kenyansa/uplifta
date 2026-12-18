// Payout funds (LED-5): reserve for a batch, then for each transfer settle
// what was paid or release what was not.
import { withTransaction, type Pool } from "@uplifta/db";
import {
  compare,
  convert,
  inverseRate,
  isNegative,
  isPositive,
  isZero,
  money,
  negate,
  subtract,
  type Money,
} from "@uplifta/money";
import type { Actor } from "./audit.ts";
import { FX_CLEARING, FX_ROUNDING, payoutReserved, programmeFund, railFloat } from "./chart.ts";
import { LedgerError } from "./errors.ts";
import { rateById, type RateSnapshot } from "./fx.ts";
import { post, postEntries, postEntry, type Line, type Posted, type Posting } from "./posting.ts";

/**
 * Settling and releasing one attempt share this posting kind, so the posting
 * key lets an attempt end only once: paid or released, never both.
 */
const CLOSED = { sourceType: "payout_attempt", postingKind: "reservation_closed" } as const;

export interface Reserve {
  /** The batch being funded, or the attempt when a released transfer is tried again. */
  reservationId: string;
  programmeId: string;
  amount: Money;
}

/** programme_fund → payout_reserved. Refused if the fund does not hold enough. */
export const reserve = (
  pool: Pool,
  { reservationId, programmeId, amount }: Reserve,
  actor: Actor,
) =>
  post(
    pool,
    {
      sourceType: "payout_reservation",
      sourceId: reservationId,
      postingKind: "funds_reserved",
      fxRateId: null,
      lines: [
        { account: programmeFund(programmeId), side: "debit", amount },
        { account: payoutReserved(programmeId), side: "credit", amount },
      ],
    },
    actor,
  );

export interface Release {
  attemptId: string;
  programmeId: string;
  amount: Money;
}

/** payout_reserved → programme_fund, for an attempt that definitely failed (§8.3). */
export const release = (pool: Pool, { attemptId, programmeId, amount }: Release, actor: Actor) =>
  post(
    pool,
    {
      ...CLOSED,
      sourceId: attemptId,
      fxRateId: null,
      lines: [
        { account: payoutReserved(programmeId), side: "debit", amount },
        { account: programmeFund(programmeId), side: "credit", amount },
      ],
    },
    actor,
  );

export interface Settle {
  attemptId: string;
  programmeId: string;
  /** What was reserved for the transfer, in the fund's currency. */
  reserved: Money;
  rail: string;
  /** What the beneficiary received. */
  paid: Money;
  /** The rate the batch was priced at. */
  fxRateId: string;
}

/**
 * payout_reserved → rail_float, for a confirmed transfer. A transfer's share
 * of its batch can differ from its own conversion by one minor unit, which
 * goes to fx_rounding (§5.1). More than that is a mistake, and is refused.
 */
function settlement(input: Settle, rate: RateSnapshot | undefined): Posting {
  const { attemptId, programmeId, reserved, rail, paid, fxRateId } = input;
  if (rate === undefined) {
    throw new LedgerError("unknown_fx_rate", `There is no rate ${fxRateId}.`);
  }
  const toFund = rate.from === paid.currency ? rate : inverseRate(rate);
  if (toFund.from !== paid.currency || toFund.to !== reserved.currency) {
    throw new LedgerError(
      "invalid_conversion",
      `Rate ${rate.id} is for ${rate.from} and ${rate.to}.`,
    );
  }
  const converted = convert(paid, toFund).converted;
  const difference = subtract(reserved, converted);
  const size = isNegative(difference) ? negate(difference) : difference;
  if (isZero(converted) || compare(size, money(1n, size.currency)) > 0) {
    throw new LedgerError(
      "reserved_amount_mismatch",
      "The reserved amount is not what was paid, at this rate.",
    );
  }
  const rounding: Line[] = isZero(size)
    ? []
    : [{ account: FX_ROUNDING, side: isPositive(difference) ? "credit" : "debit", amount: size }];
  return {
    ...CLOSED,
    sourceId: attemptId,
    fxRateId,
    lines: [
      { account: payoutReserved(programmeId), side: "debit", amount: reserved },
      { account: FX_CLEARING, side: "credit", amount: converted },
      ...rounding,
      { account: FX_CLEARING, side: "debit", amount: paid },
      { account: railFloat(rail, paid.currency), side: "credit", amount: paid },
    ],
  };
}

export const settle = (pool: Pool, input: Settle, actor: Actor): Promise<Posted> =>
  withTransaction(pool, async (client) =>
    postEntry(client, settlement(input, await rateById(client, input.fxRateId)), actor),
  );

/** What payments settled together have in common. */
export type SettleMany = Pick<Settle, "programmeId" | "rail" | "fxRateId"> & {
  payments: readonly Pick<Settle, "attemptId" | "reserved" | "paid">[];
};

/**
 * `settle` for many payments of one batch and rail, in one transaction. They
 * all change the same two balances, so one by one they only wait for each
 * other. An entry each, as ever; but if one is refused, none is booked.
 */
export const settleMany = (
  pool: Pool,
  { payments, ...common }: SettleMany,
  actor: Actor,
): Promise<Posted[]> =>
  withTransaction(pool, async (client) => {
    const rate = await rateById(client, common.fxRateId);
    return postEntries(
      client,
      payments.map((payment) => settlement({ ...common, ...payment }, rate)),
      actor,
    );
  });
