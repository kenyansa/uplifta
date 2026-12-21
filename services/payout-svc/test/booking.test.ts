// What became of the money, in the books of the real ledger-svc (spec §7 LED-5).
import { PayoutTransferChangedV3, uuidV7, events } from "@uplifta/contracts";
import { convert, multiply } from "@uplifta/money";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { LEDGER } from "../../ledger-svc/src/audit.ts";
import { openAccounts, programmeAccounts } from "../../ledger-svc/src/chart.ts";
import { post } from "../../ledger-svc/src/posting.ts";
import {
  credit,
  debit,
  posting,
  startLedger,
  type TestLedger,
} from "../../ledger-svc/test/helpers.ts";
import { bookRound } from "../src/booking.ts";
import { httpLedger, type Ledger } from "../src/peers.ts";
import { hearFromRail } from "../src/transfers.ts";
import {
  AMOUNT,
  approver,
  call,
  funded,
  lines,
  logger,
  mpesa,
  onlyOne,
  pool,
  round,
  settles,
  startCopy,
  statuses,
  type Who,
} from "./harness.ts";

const FLOAT = "rail_float:mpesa-ke:KES";
const maker: Who = { id: "mary", roles: ["finance_maker"] };
let books: TestLedger;
let real: Ledger;
/** The real one, but a test can lose its answers. */
let losesAnswers = false;
let alone = 0;
const ledger: Pick<Ledger, "settle" | "settleMany" | "release"> = {
  settleMany: (paid) => real.settleMany(paid).then(lose),
  settle: (paid) => {
    alone++;
    return real.settle(paid).then(lose);
  },
  release: (unpaid) => real.release(unpaid).then(lose),
};
const lose = () => {
  if (losesAnswers) throw new Error("timeout");
};
const bookNow = () => bookRound({ pool, logger, ledger });

beforeAll(async () => {
  books = await startLedger(inject("pgUrl"), 20);
  await books.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = books.app.server.address() as AddressInfo;
  real = httpLedger({
    baseUrl: `http://127.0.0.1:${String(port)}`,
    token: () => books.auth.serviceToken("payout-svc", "ledger-svc"),
  });
});
afterAll(() => books.close());
beforeEach(() => {
  losesAnswers = false;
  alone = 0;
});

async function balance(account: string): Promise<bigint> {
  const { rows } = await books.pool.query<{ balance: bigint }>(
    "SELECT balance FROM account_balances WHERE account_code = $1",
    [account],
  );
  return rows[0]?.balance ?? -1n;
}
const closings = async (): Promise<number> => {
  const { rows } = await books.pool.query<{ count: number }>(
    "SELECT count(*)::integer AS count FROM journal_entries WHERE posting_kind = 'reservation_closed'",
  );
  return rows[0]?.count ?? 0;
};
const fillFloat = (payments: bigint) => {
  const { amount } = multiply(AMOUNT, payments);
  return post(
    books.pool,
    posting([debit(FLOAT, amount, "KES"), credit("general_reserve:KES", amount, "KES")]),
    LEDGER,
  );
};

/** A funded batch whose money the ledger really has reserved. */
async function reserved(count: number) {
  const programmeId = uuidV7();
  await openAccounts(books.pool, programmeAccounts(programmeId), LEDGER);
  const rate = await real.latestRate("KES", "USD");
  const each = convert(AMOUNT, rate).converted;
  const total = multiply(each, BigInt(count));
  await post(
    books.pool,
    posting([
      debit("bank_cash:USD", total.amount, "USD"),
      credit(`programme_fund:${programmeId}`, total.amount, "USD"),
    ]),
    LEDGER,
  );
  const batch = await funded(count, { programmeId, rate, fundAmount: each.amount });
  await real.reserve({ id: batch.id, programmeId, amount: total });
  const holds = async () => ({
    fund: await balance(`programme_fund:${programmeId}`),
    reserved: await balance(`payout_reserved:${programmeId}`),
  });
  expect(await holds()).toEqual({ fund: 0n, reserved: total.amount });
  return { ...batch, holds, each: each.amount, total: total.amount };
}
const batchStatus = async (id: string) => {
  const { rows } = await pool.query<{ status: string }>(
    "SELECT status FROM payout_batches WHERE id = $1",
    [id],
  );
  return rows[0]?.status;
};
async function resolve(transferId: string, outcome: string, more: object = {}) {
  const resolution = uuidV7();
  const proposed = await call(maker, "POST", `/transfers/${transferId}/resolutions`, {
    resolution_id: resolution,
    outcome,
    reason: "Seen in the portal",
    ...more,
  });
  expect(proposed.status).toBe(200);
  expect((await call(approver, "POST", `/resolutions/${resolution}/approve`)).status).toBe(200);
}

describe("a payment that arrived", () => {
  it("leaves the reserve and the float once, however often it is booked", async () => {
    await fillFloat(12n);
    const [float, before] = [await balance(FLOAT), await closings()];
    const batch = await reserved(12);
    await round(await startCopy());
    await settles({ confirmed: 12 });
    expect(await batchStatus(batch.id)).toBe("dispatching");
    // Two copies of the service at once, and then again.
    await Promise.all([bookNow(), bookNow()]);
    await bookNow();
    expect(await statuses()).toEqual({ booked: 12 });
    expect(alone).toBe(0);
    expect(await batch.holds()).toEqual({ fund: 0n, reserved: 0n });
    expect(await balance(FLOAT)).toBe(float - 12n * AMOUNT.amount);
    expect(await closings()).toBe(before + 12);
    expect(await batchStatus(batch.id)).toBe("completed");

    const { rows } = await pool.query<{ payload: unknown }>(
      "SELECT payload FROM outbox WHERE topic = 'payout.transfer.events'",
    );
    const told = rows.map(({ payload }) => events.parse(payload));
    expect(told.every((event) => event.version === PayoutTransferChangedV3.version)).toBe(true);
    const booked = told.filter(({ payload }) => "status" in payload && payload.status === "booked");
    expect(booked).toHaveLength(12);
    // Each says by what reference it went, and what the rail called it (§8.5).
    const attempts = await pool.query<{ transfer_id: string; reference: string; rail_id: string }>(
      "SELECT transfer_id, reference, rail_id FROM transfer_attempts WHERE status = 'confirmed'",
    );
    const sent = new Map(attempts.rows.map(({ transfer_id, ...row }) => [transfer_id, row]));
    for (const { payload } of booked) {
      if (!("attempts" in payload)) throw new Error("no attempts");
      const ours = sent.get(payload.transfer_id);
      expect(ours).toBeDefined();
      expect(payload.attempts).toEqual([
        expect.objectContaining({ number: 1, status: "confirmed", ...ours }),
      ]);
    }
  });

  it("is booked once if the ledger's answer is lost", async () => {
    await fillFloat(1n);
    const [float, before] = [await balance(FLOAT), await closings()];
    const batch = await reserved(1);
    await round(await startCopy());
    await settles({ confirmed: 1 });
    losesAnswers = true;
    await bookNow();
    expect([await statuses(), await batchStatus(batch.id)]).toEqual([
      { confirmed: 1 },
      "dispatching",
    ]);
    expect(lines.some((line) => line.includes("could not book a payment; will retry"))).toBe(true);
    losesAnswers = false;
    await bookNow();
    expect(await statuses()).toEqual({ booked: 1 });
    expect(await closings()).toBe(before + 1);
    expect(await balance(FLOAT)).toBe(float - AMOUNT.amount);
  });

  it("waits while the float in our books is empty, and everybody can see why", async () => {
    const left = await balance(FLOAT);
    if (left > 0n) {
      await post(
        books.pool,
        posting([credit(FLOAT, left, "KES"), debit("general_reserve:KES", left, "KES")]),
        LEDGER,
      );
    }
    const batch = await reserved(1);
    const [id = ""] = batch.transfers;
    await round(await startCopy());
    await settles({ confirmed: 1 });
    await bookNow();
    await pool.query("UPDATE transfers SET book_after = now()");
    // Asked again, refused again, but said once.
    await bookNow();
    expect((await call(maker, "GET", `/transfers/${id}`)).body).toMatchObject({
      status: "confirmed",
      booking_problem: "insufficient_funds",
    });
    expect(
      lines.filter((line) => line.includes("the ledger refused to book payments")),
    ).toHaveLength(1);
    expect(await batchStatus(batch.id)).toBe("dispatching");

    await fillFloat(1n);
    await pool.query("UPDATE transfers SET book_after = now()");
    await bookNow();
    expect((await call(maker, "GET", `/transfers/${id}`)).body).toMatchObject({
      status: "booked",
      booking_problem: null,
    });
    expect(await batchStatus(batch.id)).toBe("completed");
  });

  it("is booked though the float has not enough for all that arrived with it", async () => {
    const left = await balance(FLOAT);
    const wanted = 2n * AMOUNT.amount + 1n;
    const [more, less] = [wanted > left ? wanted - left : 0n, left > wanted ? left - wanted : 0n];
    const reserve = "general_reserve:KES";
    const change =
      more > 0n
        ? [debit(FLOAT, more, "KES"), credit(reserve, more, "KES")]
        : [credit(FLOAT, less, "KES"), debit(reserve, less, "KES")];
    if (more + less > 0n) await post(books.pool, posting(change), LEDGER);
    const before = await closings();
    const batch = await reserved(5);
    await round(await startCopy());
    await settles({ confirmed: 5 });
    await bookNow();
    expect(await statuses()).toEqual({ booked: 2, confirmed: 3 });
    expect([alone, await closings(), await balance(FLOAT)]).toEqual([5, before + 2, 1n]);
    expect(await batch.holds()).toEqual({ fund: 0n, reserved: 3n * batch.each });
    // They wait their minute, and are not asked about meanwhile.
    await bookNow();
    expect(alone).toBe(5);

    await fillFloat(3n);
    await pool.query("UPDATE transfers SET book_after = now() WHERE status = 'confirmed'");
    await bookNow();
    expect([alone, await statuses()]).toEqual([5, { booked: 5 }]);
    expect(await batch.holds()).toEqual({ fund: 0n, reserved: 0n });
    expect(await closings()).toBe(before + 5);
    expect(await batchStatus(batch.id)).toBe("completed");
  });

  it("is booked with all the others, however many there are", async () => {
    await fillFloat(230n);
    const before = await closings();
    const batch = await reserved(230);
    await round(await startCopy());
    await settles({ confirmed: 230 });
    await bookNow();
    expect([alone, await statuses()]).toEqual([0, { booked: 230 }]);
    expect(await closings()).toBe(before + 230);
    expect(await batch.holds()).toEqual({ fund: 0n, reserved: 0n });
    expect(await batchStatus(batch.id)).toBe("completed");
  });

  it("that people found, though the rail had said no, is booked too", async () => {
    await fillFloat(1n);
    const batch = await reserved(1);
    mpesa.answer = () => ({ state: "failed", code: "account_not_found" });
    await round(await startCopy());
    await settles({ manual_review: 1 });
    await resolve(batch.transfers[0] ?? "", "paid", { rail_id: "SLK1" });
    await bookNow();
    expect(await statuses()).toEqual({ booked: 1 });
    expect(await batch.holds()).toEqual({ fund: 0n, reserved: 0n });
  });
});

describe("a payment that did not arrive", () => {
  it("keeps its money until two people give it up (D27), then the fund has it back", async () => {
    await fillFloat(1n);
    const batch = await reserved(2);
    let first = true;
    mpesa.answer = (order) => {
      if (!first) return { state: "failed", code: "account_not_found" };
      first = false;
      return { state: "paid", railId: "P1", amount: order.amount };
    };
    await round(await startCopy());
    await settles({ confirmed: 1, manual_review: 1 });
    await bookNow();
    expect(await statuses()).toEqual({ booked: 1, manual_review: 1 });
    expect(await batch.holds()).toEqual({ fund: 0n, reserved: batch.each });
    expect(await batchStatus(batch.id)).toBe("dispatching");

    const { rows } = await pool.query<{ id: string; reference: string }>(
      `SELECT t.id, a.reference FROM transfers t JOIN transfer_attempts a ON a.transfer_id = t.id
        WHERE t.status = 'manual_review'`,
    );
    const [unpaid] = rows;
    if (unpaid === undefined) throw new Error("none");
    await resolve(unpaid.id, "not_paid");
    await bookNow();
    await bookNow();
    expect(await statuses()).toEqual({ booked: 1, reserve_released: 1 });
    expect(await batch.holds()).toEqual({ fund: batch.each, reserved: 0n });
    expect(await batchStatus(batch.id)).toBe("partially_failed");

    // The rail changes its mind after all that: a case for reconciliation.
    const by = { rail: "mpesa-ke", reference: unpaid.reference };
    await hearFromRail(pool, logger, by, { state: "paid", railId: "LATE" });
    expect(await statuses()).toEqual({ booked: 1, reserve_released: 1 });
    expect(lines.some((line) => line.includes("a payment that had ended"))).toBe(true);
  });

  it("and will be tried again keeps its money", async () => {
    const batch = await reserved(1);
    mpesa.answer = () => ({ state: "failed", code: "insufficient_float" });
    await round(await startCopy());
    await settles({ failed: 1 });
    await bookNow();
    expect(await statuses()).toEqual({ failed: 1 });
    expect(await batch.holds()).toEqual({ fund: 0n, reserved: batch.total });
  });
});

it("the database refuses what the code would not do", async () => {
  const batch = await funded(1);
  mpesa.answer = () => ({ state: "failed", code: "insufficient_float" });
  await round(await startCopy());
  await settles({ failed: 1 });
  const to = (status: string) => pool.query("UPDATE transfers SET status = $1", [status]);
  await expect(to("reserve_released")).rejects.toThrow("may have been paid");
  await expect(to("booked")).rejects.toThrow("cannot go from failed to booked");
  for (const status of ["completed", "partially_failed"]) {
    await expect(
      pool.query("UPDATE payout_batches SET status = $2 WHERE id = $1", [batch.id, status]),
    ).rejects.toThrow("still open");
  }
  expect((await onlyOne()).status).toBe("failed");
});
