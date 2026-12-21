// recon-svc's copy of payments and the ledger's closings, from their events
// (ADR-0012): each once, and never older news over newer.
import { randomUUID } from "node:crypto";
import {
  LedgerEntryPostedV1,
  PayoutTransferChangedV2,
  PayoutTransferChangedV3,
  createEvent,
  encodeEvent,
  uuidV7,
  type EventDefinition,
  type EventOf,
} from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { processOnce } from "@uplifta/inbox";
import { money } from "@uplifta/money";
import { createTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { noteNews, reconEvents } from "../src/copies.ts";
import { migrationSets } from "../src/server.ts";

let pool: Pool;
beforeAll(async () => {
  const url = await createTestDatabase(inject("pgUrl"), "recon_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "recon-copies-test" });
});
afterAll(() => pool.end());
beforeEach(async () => {
  await pool.query("TRUNCATE inbox, ledger_closings, payment_attempts, payments");
});

let offset = 0n;
async function hear<D extends EventDefinition>(definition: D, event: EventOf<D>) {
  return processOnce(pool, {
    consumer: "recon-svc",
    registry: reconEvents,
    handler: noteNews,
    message: {
      topic: definition.topic,
      partition: 0,
      offset: offset++,
      value: JSON.stringify(encodeEvent(definition, event)),
      headers: {},
    },
  });
}

const KES = money(300_000n, "KES");
function payment(transfer = uuidV7()) {
  const common = {
    transfer_id: transfer,
    batch_id: uuidV7(),
    programme_id: uuidV7(),
    cycle_id: uuidV7(),
    beneficiary_id: uuidV7(),
    country: "KE" as const,
    rail: "mpesa-ke" as const,
    amount: KES,
    reason: null,
  };
  const first = { attempt_id: uuidV7(), number: 1, reference: randomUUID() };
  const second = { attempt_id: uuidV7(), number: 2, reference: randomUUID() };
  const at = (version: number, minutes: number) => ({
    producer: "payout-svc",
    trace_id: "b".repeat(32),
    aggregate_id: transfer,
    aggregate_version: version,
    occurred_at: new Date(Date.UTC(2027, 0, 15, 9, minutes)).toISOString(),
  });
  return {
    transfer,
    first,
    second,
    submitted: createEvent(PayoutTransferChangedV3, {
      ...at(4, 0),
      payload: {
        ...common,
        status: "submitted",
        attempts: [{ ...first, status: "submitted", rail_id: null }],
      },
    }),
    paidOnSecond: createEvent(PayoutTransferChangedV3, {
      ...at(9, 30),
      payload: {
        ...common,
        status: "confirmed",
        attempts: [
          { ...first, status: "failed", rail_id: null },
          { ...second, status: "confirmed", rail_id: "SBX77" },
        ],
      },
    }),
    old: createEvent(PayoutTransferChangedV2, {
      ...at(3, 0),
      payload: { ...common, status: "funds_reserved" },
    }),
  };
}

function closing(attempt: string, kind: "paid" | "released") {
  const reserved = money(231n, "USD");
  const lines =
    kind === "paid"
      ? [
          { account: "payout_reserved:p", side: "debit" as const, amount: reserved },
          { account: "fx_clearing", side: "credit" as const, amount: reserved },
          { account: "fx_clearing", side: "debit" as const, amount: KES },
          { account: "rail_float:mpesa-ke:KES", side: "credit" as const, amount: KES },
        ]
      : [
          { account: "payout_reserved:p", side: "debit" as const, amount: reserved },
          { account: "programme_fund:p", side: "credit" as const, amount: reserved },
        ];
  const entry = uuidV7();
  return createEvent(LedgerEntryPostedV1, {
    producer: "ledger-svc",
    trace_id: "c".repeat(32),
    aggregate_id: entry,
    aggregate_version: 1,
    payload: {
      entry_id: entry,
      source_type: "payout_attempt",
      source_id: attempt,
      posting_kind: "reservation_closed",
      fx_rate_id: kind === "paid" ? "seed:USD-KES" : null,
      lines,
    },
  });
}

const attempts = async () =>
  (
    await pool.query<{
      number: number;
      status: string;
      rail_id: string | null;
      confirmed: boolean;
    }>(
      `SELECT number, status, rail_id, confirmed_at IS NOT NULL AS confirmed
         FROM payment_attempts ORDER BY number`,
    )
  ).rows;

describe("a payment", () => {
  it("is kept as its latest news has it, with every attempt and its reference", async () => {
    const it = payment();
    await hear(PayoutTransferChangedV3, it.submitted);
    await hear(PayoutTransferChangedV3, it.paidOnSecond);
    const { rows } = await pool.query("SELECT status, amount, currency, version FROM payments");
    expect(rows).toEqual([{ status: "confirmed", amount: 300_000n, currency: "KES", version: 9 }]);
    expect(await attempts()).toEqual([
      { number: 1, status: "failed", rail_id: null, confirmed: false },
      { number: 2, status: "confirmed", rail_id: "SBX77", confirmed: true },
    ]);
    const refs = await pool.query<{ reference: string }>(
      "SELECT reference FROM payment_attempts ORDER BY number",
    );
    expect(refs.rows.map(({ reference }) => reference)).toEqual([
      it.first.reference,
      it.second.reference,
    ]);
  });

  it("is not set back by news that comes late, twice, or from before there were attempts", async () => {
    const it = payment();
    await hear(PayoutTransferChangedV3, it.paidOnSecond);
    expect(await hear(PayoutTransferChangedV3, it.paidOnSecond)).toBe("duplicate");
    await hear(PayoutTransferChangedV3, it.submitted);
    await hear(PayoutTransferChangedV2, it.old);
    const { rows } = await pool.query("SELECT status, version FROM payments");
    expect(rows).toEqual([{ status: "confirmed", version: 9 }]);
    expect(await attempts()).toEqual([
      { number: 1, status: "failed", rail_id: null, confirmed: false },
      { number: 2, status: "confirmed", rail_id: "SBX77", confirmed: true },
    ]);
  });
});

describe("the ledger", () => {
  it("is heard of when it pays from a rail's float, or releases, and of nothing else", async () => {
    const [paid, released] = [uuidV7(), uuidV7()];
    const entry = closing(paid, "paid");
    await hear(LedgerEntryPostedV1, entry);
    expect(await hear(LedgerEntryPostedV1, entry)).toBe("duplicate");
    await hear(LedgerEntryPostedV1, closing(released, "released"));
    const other = closing(uuidV7(), "paid");
    await hear(LedgerEntryPostedV1, {
      ...other,
      payload: { ...other.payload, source_type: "allocation" },
    });
    const { rows } = await pool.query(
      "SELECT attempt_id, kind, rail, amount, currency FROM ledger_closings ORDER BY kind",
    );
    expect(rows).toEqual([
      { attempt_id: paid, kind: "paid", rail: "mpesa-ke", amount: 300_000n, currency: "KES" },
      { attempt_id: released, kind: "released", rail: null, amount: null, currency: null },
    ]);
  });
});
