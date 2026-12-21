// Builds the three sides of payments for tests: our record and the ledger's,
// as their events tell recon-svc, and the rail's statement.
import { randomUUID } from "node:crypto";
import {
  LedgerEntryPostedV1,
  PayoutTransferChangedV3,
  createEvent,
  uuidV7,
  type Rail,
} from "@uplifta/contracts";
import { withTransaction, type Pool } from "@uplifta/db";
import { money, type Money } from "@uplifta/money";
import { simulatedRails, type StatementLine } from "@uplifta/rails";
import { noteNews } from "../src/copies.ts";
import type { Statements } from "../src/statements.ts";

export const parsers = simulatedRails({
  baseUrl: "http://127.0.0.1:1",
  secret: "s".repeat(32),
  callbackBaseUrl: "http://127.0.0.1:1",
});
const mpesa = parsers.get("mpesa-ke");
if (mpesa === undefined) throw new Error("no M-Pesa");
export const MPESA = mpesa;
export const KES = (shillings: bigint): Money => money(shillings * 100n, "KES");

type AttemptStatus = "confirmed" | "failed" | "unknown";

export interface Paid {
  transferId: string;
  attemptId: string;
  reference: string;
  amount: Money;
  at: Date;
}

/** A payment of ours, as payout-svc and then the ledger announce it. */
export async function pay(
  pool: Pool,
  at: Date,
  options: {
    amount?: Money;
    status?: AttemptStatus;
    /** What the ledger did: paid this much, gave it back, or nothing yet. */
    ledger?: Money | "released" | "nothing";
  } = {},
): Promise<Paid> {
  const { amount = KES(3000n), status = "confirmed" } = options;
  const ledger = options.ledger ?? (status === "confirmed" ? amount : "nothing");
  const paid = {
    transferId: uuidV7(),
    attemptId: uuidV7(),
    reference: randomUUID(),
    amount,
    at,
  };
  const news = createEvent(PayoutTransferChangedV3, {
    producer: "payout-svc",
    trace_id: "b".repeat(32),
    aggregate_id: paid.transferId,
    aggregate_version: 6,
    occurred_at: at.toISOString(),
    payload: {
      transfer_id: paid.transferId,
      batch_id: uuidV7(),
      programme_id: uuidV7(),
      cycle_id: uuidV7(),
      beneficiary_id: uuidV7(),
      country: "KE",
      rail: "mpesa-ke",
      amount,
      status: status === "confirmed" ? "confirmed" : status === "failed" ? "failed" : "unknown",
      reason: null,
      attempts: [
        {
          attempt_id: paid.attemptId,
          number: 1,
          reference: paid.reference,
          status,
          rail_id: status === "confirmed" ? `R${paid.reference.slice(0, 8)}` : null,
        },
      ],
    },
  });
  await withTransaction(pool, (client) => noteNews(client, news));
  if (ledger !== "nothing") await book(pool, paid.attemptId, ledger, at);
  return paid;
}

export async function book(
  pool: Pool,
  attemptId: string,
  ledger: Money | "released",
  at: Date,
): Promise<void> {
  const reserved = money(2310n, "USD");
  const entry = uuidV7();
  const event = createEvent(LedgerEntryPostedV1, {
    producer: "ledger-svc",
    trace_id: "c".repeat(32),
    aggregate_id: entry,
    aggregate_version: 1,
    occurred_at: at.toISOString(),
    payload: {
      entry_id: entry,
      source_type: "payout_attempt",
      source_id: attemptId,
      posting_kind: "reservation_closed",
      fx_rate_id: ledger === "released" ? null : "seed:USD-KES",
      lines:
        ledger === "released"
          ? [
              { account: "payout_reserved:p", side: "debit", amount: reserved },
              { account: "programme_fund:p", side: "credit", amount: reserved },
            ]
          : [
              { account: "payout_reserved:p", side: "debit", amount: reserved },
              { account: "fx_clearing", side: "credit", amount: reserved },
              { account: "fx_clearing", side: "debit", amount: ledger },
              { account: "rail_float:mpesa-ke:KES", side: "credit", amount: ledger },
            ],
    },
  });
  await withTransaction(pool, (client) => noteNews(client, event));
}

/** The line the rail writes for a payment it made. */
export const lineOf = (paid: Paid, change: Partial<StatementLine> = {}): StatementLine => ({
  railId: `R${paid.reference.slice(0, 8)}`,
  reference: paid.reference,
  amount: paid.amount,
  at: new Date(paid.at.getTime() + 5_000),
  ...change,
});

/** Statements served from these, by rail and day; and how often each was asked for. */
export function railsWriting(days: Map<string, StatementLine[]>, sandboxes: string[] = []) {
  const asked: string[] = [];
  const statements: Statements = {
    parsers,
    sandboxes: new Set(sandboxes as Rail[]),
    fetch: (source, rail, day) => {
      asked.push(`${source} ${rail} ${day}`);
      const writer = parsers.get(rail);
      if (writer === undefined) return Promise.reject(new Error("no such rail"));
      return Promise.resolve(writer.writeStatement(days.get(`${rail} ${day}`) ?? []));
    },
  };
  return { statements, asked };
}
