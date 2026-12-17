// What must be true whatever went wrong (§13). Who was paid is read from the
// rails' own books, never from ours: ours could be wrong in the same way twice.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { Rail } from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import { checkBalances, checkGifts } from "../../ledger-svc/src/balance-check.ts";
import { payoutReserved } from "../../ledger-svc/src/chart.ts";
import { limitsOf } from "../../../packages/rails/src/limits.ts";
import { until, type Platform, type Programme, type Used } from "./platform.ts";

/** A batch is over when the ledger has booked it, or a person has to look at what is left. */
const OVER = new Set(["booked", "reserve_released", "manual_review", "held", "cancelled"]);

export const settled = (platform: Platform, batchId: string, withinMs: number) =>
  until(
    "every payment of the batch to end",
    async () => {
      const progress = await platform.progress(batchId);
      const states = Object.keys(progress);
      return states.length > 0 && states.every((status) => OVER.has(status)) && progress;
    },
    { withinMs, everyMs: 2000 },
  );

interface Attempt {
  id: string;
  transferId: string;
  rail: string;
  reference: string;
  status: string;
  amount: bigint;
}

/** Everything wrong with a batch. Empty lists, if all is well. */
export async function checkPayments({ db }: Platform, programme: Programme, batchId: string) {
  const { rows: transfers } = await db["payout-svc"].query<{
    id: string;
    status: string;
    fundAmount: bigint;
  }>(`SELECT id, status, fund_amount AS "fundAmount" FROM transfers WHERE batch_id = $1`, [
    batchId,
  ]);
  const { rows: attempts } = await db["payout-svc"].query<Attempt>(
    `SELECT a.id, a.transfer_id AS "transferId", a.rail, a.reference, a.status, b.amount
       FROM transfer_attempts a JOIN transfers t ON t.id = a.transfer_id
       JOIN payout_batches b ON b.id = t.batch_id WHERE t.batch_id = $1`,
    [batchId],
  );
  // The rails' books.
  const { rows: payments } = await db["rail-simulator"].query<{
    rail: string;
    reference: string;
    amount: bigint;
  }>("SELECT rail, reference, amount_minor AS amount FROM payments WHERE outcome = 'paid'");
  const paid = new Map(payments.map((each) => [`${each.rail} ${each.reference}`, each.amount]));
  const paidAttempts = attempts.filter(({ rail, reference }) => paid.has(`${rail} ${reference}`));
  const timesPaid = new Map<string, number>();
  for (const { transferId } of paidAttempts) {
    timesPaid.set(transferId, (timesPaid.get(transferId) ?? 0) + 1);
  }
  const endedWell = new Set(paidAttempts.map(({ id }) => id));
  const times = (id: string) => timesPaid.get(id) ?? 0;

  // The ledger's: one entry for each attempt that ended.
  const { rows: entries } = await db["ledger-svc"].query<{ sourceId: string }>(
    `SELECT e.source_id AS "sourceId" FROM journal_entries e
      WHERE e.source_type = 'payout_attempt' AND EXISTS (SELECT FROM journal_lines l
        WHERE l.entry_id = e.id AND l.account_code = $1)`,
    [payoutReserved(programme.id)],
  );
  const booked = new Set(entries.map(({ sourceId }) => sourceId));
  const { rows: reserve } = await db["ledger-svc"].query<{ balance: bigint }>(
    "SELECT balance FROM account_balances WHERE account_code = $1",
    [payoutReserved(programme.id)],
  );
  const open = transfers
    .filter(({ status }) => status !== "booked")
    .reduce((sum, { fundAmount }) => sum + fundAmount, 0n);

  return {
    people: transfers.length,
    paidTwice: transfers.filter(({ id }) => times(id) > 1).map(({ id }) => id),
    bookedButNotPaid: transfers
      .filter(({ id, status }) => status === "booked" && times(id) === 0)
      .map(({ id }) => id),
    /** The rail paid, and we say that they were not. */
    paidButNotBooked: transfers
      .filter(({ id, status }) => status !== "booked" && times(id) > 0)
      .map(({ id, status }) => `${id} ${status}`),
    wrongAmount: paidAttempts
      .filter(({ rail, reference, amount }) => paid.get(`${rail} ${reference}`) !== amount)
      .map(({ id }) => id),
    ledger: {
      paidWithoutEntry: paidAttempts.filter(({ id }) => !booked.has(id)).map(({ id }) => id),
      entriesWithoutPayment: [...booked].filter((id) => !endedWell.has(id)),
      /** What is still reserved, less what belongs to those who are not paid yet. */
      reserveOff: (reserve[0]?.balance ?? 0n) - open,
    },
  };
}
export const ALL_WELL = {
  paidTwice: [],
  bookedButNotPaid: [],
  paidButNotBooked: [],
  wrongAmount: [],
  ledger: { paidWithoutEntry: [], entriesWithoutPayment: [], reserveOff: 0n },
};

/** Payments at the rails that nobody here sent. */
export async function strangers({ db }: Platform): Promise<string[]> {
  const ours = await db["payout-svc"].query<{ reference: string }>(
    "SELECT reference FROM transfer_attempts",
  );
  const known = new Set(ours.rows.map(({ reference }) => reference));
  const { rows } = await db["rail-simulator"].query<{ reference: string }>(
    "SELECT reference FROM payments",
  );
  return rows.map(({ reference }) => reference).filter((reference) => !known.has(reference));
}

export async function checkBooks({ db }: Platform) {
  return {
    ...(await checkBalances(db["ledger-svc"])),
    gifts: await checkGifts(db["ledger-svc"]),
  };
}
export const BOOKS_RIGHT = { mismatches: [], unbalancedEntries: [], gifts: [] };

const WITH_OUTBOX = ["ledger-svc", "risk-svc", "payout-svc", "registry-svc", "vault-svc"] as const;

const count = async (pool: Pool, where: string): Promise<number> => {
  const { rows } = await pool.query<{ count: number }>(
    `SELECT count(*)::integer AS count ${where}`,
  );
  return rows[0]?.count ?? 0;
};

/**
 * Waits until every service has sent all its events, and says how many audit
 * events each wrote and how many of them are in the chain, where each event
 * can be only once.
 */
export async function auditTrail({ db }: Platform, withinMs: number) {
  const wrote = (name: Used) => count(db[name], "FROM outbox WHERE event_type = 'audit.recorded'");
  const arrived = async (name: Used) => {
    const { rows } = await db["audit-svc"].query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM audit_events WHERE producer = $1",
      [name],
    );
    return rows[0]?.count ?? 0;
  };
  for (const name of WITH_OUTBOX) {
    await until(
      `${name} to send its events`,
      async () => (await count(db[name], "FROM outbox WHERE published_at IS NULL")) === 0,
      { withinMs, everyMs: 1000 },
    );
  }
  let before = -1;
  await until(
    "the audit trail to come to rest",
    async () => {
      const now = await count(db["audit-svc"], "FROM audit_events");
      const rest = now === before;
      before = now;
      return rest;
    },
    { withinMs, everyMs: 5000 },
  );
  return Promise.all(
    WITH_OUTBOX.map(async (name) => ({
      name,
      wrote: await wrote(name),
      inTheChain: await arrived(name),
    })),
  );
}

/** The rails that took more in some ten seconds than we may send them. */
export async function overrun({ db }: Platform): Promise<string[]> {
  const { rows } = await db["rail-simulator"].query<{ rail: Rail; most: number }>(
    `SELECT rail, max(n)::integer AS most FROM (
       SELECT rail, count(*) OVER (PARTITION BY rail ORDER BY accepted_at
         RANGE BETWEEN CURRENT ROW AND interval '10 seconds' FOLLOWING) AS n FROM payments) p
      GROUP BY rail ORDER BY rail`,
  );
  // One second's worth more: what waited for a slow moment may arrive together.
  return rows
    .filter(({ rail, most }) => most > 11 * limitsOf(rail).perSecond)
    .map(({ rail, most }) => `${rail} took ${String(most)} in ten seconds`);
}

/** Log files with one of the beneficiaries' numbers in them (§5.5). Not which: this is printed. */
export async function numbersInLogs({ logFiles, numbers }: Platform): Promise<string[]> {
  const found: string[] = [];
  const codes = /^(?:25[456]|26[57])/;
  const known = new Set([...numbers].flatMap((number) => [number, number.replace(codes, "")]));
  for (const file of logFiles) {
    for await (const line of createInterface({ input: createReadStream(file) })) {
      const runs = line.match(/(?<![\da-f-])0?\d{8,12}(?![\da-f-])/g) ?? [];
      if (runs.some((run) => known.has(run) || known.has(run.replace(/^0/, "")))) {
        found.push(file);
        break;
      }
    }
  }
  return found;
}
