// Gifts go back, also from a programme, but never from a beneficiary (ADR-0007).
import { uuidV7 } from "@uplifta/contracts";
import { createLogger } from "@uplifta/logger";
import { convert, inverseRate, money, type CurrencyCode } from "@uplifta/money";
import fc from "fast-check";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { allocateRestricted, type Programme } from "../src/allocations.ts";
import { LEDGER } from "../src/audit.ts";
import { checkBalances, checkGifts } from "../src/balance-check.ts";
import { release, reserve, settle } from "../src/funds.ts";
import { latestRate } from "../src/fx.ts";
import { post } from "../src/posting.ts";
import { giftStatus, holdRefund, type CoverageSource } from "../src/refunds.ts";
import { IN, giving } from "./giving.ts";
import { credit, debit, posting, startLedger, wire, type TestLedger } from "./helpers.ts";

let ledger: TestLedger;
const logger = createLogger({ service: "ledger-svc", level: "silent" });
beforeEach(async () => {
  ledger = await startLedger(inject("pgUrl"), 12);
  return async () => {
    expect(await checkBalances(ledger.pool)).toEqual({ mismatches: [], unbalancedEntries: [] });
    expect(await checkGifts(ledger.pool)).toEqual([]);
    await ledger.close();
  };
});
const { programme, give, refund, failRefund, held, fund, left, byHand, sent } = giving(
  () => ledger,
);

const hold = (
  donationId: string,
  amount: bigint,
  currency: CurrencyCode,
  coverage: CoverageSource | null = null,
  refundId = uuidV7(),
) =>
  holdRefund(
    ledger.pool,
    { refundId, donationId, amount: money(amount, currency), coverage },
    LEDGER,
  );
const use = (to: Programme, cents: bigint, reservationId = uuidV7()) =>
  reserve(ledger.pool, { reservationId, programmeId: to.id, amount: money(cents, "USD") }, LEDGER);
/** Pays what was reserved: cents in US dollars, in shillings to a phone. */
async function pay(to: Programme, cents: bigint) {
  const rate = await latestRate(ledger.pool, "USD", "KES");
  if (rate === undefined) throw new Error("no rate");
  const paid = convert(money(cents, "USD"), rate).converted;
  await post(
    ledger.pool,
    posting([
      debit("rail_float:mpesa-ke:KES", paid.amount, "KES"),
      credit("general_reserve:KES", paid.amount, "KES"),
    ]),
    LEDGER,
  );
  expect(convert(paid, inverseRate(rate)).converted.amount).toBe(cents);
  await settle(
    ledger.pool,
    {
      attemptId: uuidV7(),
      programmeId: to.id,
      reserved: money(cents, "USD"),
      rail: "mpesa-ke",
      paid,
      fxRateId: rate.id,
    },
    LEDGER,
  );
}
/** Our own money, as recon-svc books it from the bank. */
const fillReserve = (amount: bigint, currency: CurrencyCode) =>
  post(
    ledger.pool,
    posting([
      debit(`bank_cash:${currency}`, amount, currency),
      credit(`general_reserve:${currency}`, amount, currency),
    ]),
    LEDGER,
  );
const where = async (id: string) => (await giftStatus(ledger.pool, id))?.disbursement;

describe("a gift nobody has allocated", () => {
  it("is set aside, then leaves the books when the gateway has given it back", async () => {
    const malawi = await programme("MW");
    const [id, refundId] = [await give(1000n, "GBP", undefined, 60n), uuidV7()];
    await hold(id, 1000n, "GBP", null, refundId);
    expect(await held("refund_clearing:GBP", "GBP")).toBe(1000n);
    // Nobody can allocate it any more.
    await expect(byHand(malawi, 1n, "GBP")).rejects.toMatchObject({ code: "insufficient_funds" });

    await refund(id, 1000n, "GBP", refundId);
    await refund(id, 1000n, "GBP", refundId);
    expect(await held("refund_clearing:GBP", "GBP")).toBe(0n);
    // The whole gift went back; PayPal kept its fee, which is our loss.
    expect(await held("gateway_receivable:GBP", "GBP")).toBe(-60n);
    expect(await held("fee_adjustments:GBP", "GBP")).toBe(60n);
    expect(await held("processing_fees:GBP", "GBP")).toBe(0n);
  });

  it("is free again when the gateway refuses, once", async () => {
    const [id, refundId] = [await give(1000n, "GBP"), uuidV7()];
    await hold(id, 1000n, "GBP", null, refundId);
    await failRefund(id, 1000n, "GBP", refundId);
    await failRefund(id, 1000n, "GBP", refundId);
    expect(await left(id)).toEqual({ available: 1000n, allocated: 0n });
    await expect(hold(id, 1000n, "GBP", null, refundId)).rejects.toMatchObject({
      code: "posting_conflict",
    });
    // Another try is another refund.
    await hold(id, 1000n, "GBP");
  });

  it("holds once, however often and at once it is asked", async () => {
    const [id, refundId] = [await give(1000n, "GBP"), uuidV7()];
    const answers = await Promise.all(
      [1, 2, 3, 4].map(() => hold(id, 1000n, "GBP", null, refundId)),
    );
    expect(answers.filter(({ created }) => created)).toHaveLength(1);
    await expect(hold(id, 999n, "GBP", null, refundId)).rejects.toMatchObject({
      code: "posting_conflict",
    });
    expect(await held("refund_clearing:GBP", "GBP")).toBe(1000n);
  });
});

describe("a gift with a programme that has not used it", () => {
  it("leaves the programme at the rate it came, and the programme is short of it again", async () => {
    const malawi = await programme("MW");
    const id = await give(5000n, "GBP", IN("MW"));
    const other = await give(5000n, "GBP", IN("MW"));
    await allocateRestricted(ledger.pool, logger);
    expect(await fund(malawi)).toBe(12820n);
    await hold(id, 5000n, "GBP");
    expect(await fund(malawi)).toBe(6410n);
    expect(await held("fx_clearing")).toBe(-6410n);
    expect(await held("fx_clearing", "GBP")).toBe(5000n);
    expect(await where(id)).toBeNull();
    expect(await where(other)).toBe("not_started");

    const reversed = (await sent("allocation.events")).filter(
      (event) => event.type === "allocation.reversed",
    );
    expect(reversed).toMatchObject([
      {
        payload: {
          programme_id: malawi.id,
          donation_id: id,
          fund_amount: { amount: 6410n, currency: "USD" },
          fx_rate_id: "seed:USD-GBP:2026-12-01T00:00:00.000Z",
        },
      },
    ]);
    // The allocation itself is as it was.
    const { rows } = await ledger.pool.query("SELECT amount FROM allocations ORDER BY id");
    expect(rows).toEqual([{ amount: 5000n }, { amount: 5000n }]);
  });

  it("goes back to it when the gateway refuses", async () => {
    const malawi = await programme("MW");
    const [id, refundId] = [await give(5000n, "GBP", IN("MW")), uuidV7()];
    await allocateRestricted(ledger.pool, logger);
    await hold(id, 5000n, "GBP", null, refundId);
    expect(await allocateRestricted(ledger.pool, logger)).toBe(0);
    await failRefund(id, 5000n, "GBP", refundId);
    expect(await allocateRestricted(ledger.pool, logger)).toBe(1);
    expect(await fund(malawi)).toBe(6410n);
    expect(await where(id)).toBe("not_started");
  });

  it("is taken back for a refund made in PayPal's own dashboard, too", async () => {
    const malawi = await programme("MW");
    const id = await give(5000n, "GBP", IN("MW"));
    await allocateRestricted(ledger.pool, logger);
    await refund(id, 5000n, "GBP");
    expect(await fund(malawi)).toBe(0n);
    expect(await left(id)).toEqual({ available: 0n, allocated: 0n });
  });

  it("comes back from every programme it is in, crumbs included", async () => {
    const [malawi, kenya] = [await programme("MW"), await programme("KE")];
    const crumb = await give(1n, "KES");
    const id = await give(20000n, "KES");
    // The crumb is worth nothing by itself, so its part of the fund is zero.
    await byHand(malawi, 10001n, "KES");
    await byHand(kenya, 5000n, "KES");
    await hold(crumb, 1n, "KES");
    await hold(id, 20000n, "KES");
    expect([await fund(malawi), await fund(kenya)]).toEqual([0n, 0n]);
  });
});

describe("a gift that payouts have used", () => {
  it("the oldest gifts are used first, and each knows how far it has come", async () => {
    const kenya = await programme("KE");
    const ids = [
      await give(1000n, "USD", IN("KE")),
      await give(1000n, "USD", IN("KE")),
      await give(1000n, "USD", IN("KE")),
    ] as const;
    for (const _ of ids) await allocateRestricted(ledger.pool, logger);
    const states = async () => [await where(ids[0]), await where(ids[1]), await where(ids[2])];
    const { rows } = await ledger.pool.query<{ donation_id: string }>(
      `SELECT m.donation_id FROM gift_movements m JOIN allocations a ON a.id = m.allocation_id
       ORDER BY a.created_at, a.id`,
    );
    expect(rows.map((row) => row.donation_id)).toEqual(ids);

    const attempt = uuidV7();
    await use(kenya, 1500n, attempt);
    expect(await states()).toEqual(["pending", "pending", "not_started"]);
    await pay(kenya, 1000n);
    expect(await states()).toEqual(["disbursed", "pending", "not_started"]);
    await release(
      ledger.pool,
      { attemptId: attempt, programmeId: kenya.id, amount: money(500n, "USD") },
      LEDGER,
    );
    expect(await states()).toEqual(["disbursed", "not_started", "not_started"]);
    // Taking back an untouched one changes nothing for the others.
    await hold(ids[1], 1000n, "USD");
    expect(await states()).toEqual(["disbursed", null, "not_started"]);
  });

  it("is refused, whole: what is still untouched stays where it is", async () => {
    const [malawi, kenya] = [await programme("MW"), await programme("KE")];
    const id = await give(1000n, "USD");
    await byHand(malawi, 400n, "USD");
    await byHand(kenya, 400n, "USD");
    await use(malawi, 1n);
    await expect(hold(id, 1000n, "USD")).rejects.toMatchObject({ code: "gift_disbursed" });
    expect([await fund(malawi), await fund(kenya)]).toEqual([399n, 400n]);
    expect(await left(id)).toEqual({ available: 200n, allocated: 800n });
  });

  it("is paid back by the reserve if somebody says so, and the beneficiary keeps the money", async () => {
    const kenya = await programme("KE");
    const [id, refundId] = [await give(1000n, "USD"), uuidV7()];
    await byHand(kenya, 700n, "USD");
    await use(kenya, 700n);
    await pay(kenya, 700n);
    await expect(hold(id, 1000n, "USD", "general_reserve")).rejects.toMatchObject({
      code: "insufficient_funds",
    });
    await fillReserve(800n, "USD");
    const { hold: made } = await hold(id, 1000n, "USD", "general_reserve", refundId);
    expect(made).toMatchObject({ fromGift: { amount: 300n }, fromReserve: { amount: 700n } });
    await refund(id, 1000n, "USD", refundId);
    expect(await held("general_reserve:USD")).toBe(100n);
    expect(await held("refund_clearing:USD")).toBe(0n);
    expect(await where(id)).toBe("disbursed");
    // Not twice.
    await fillReserve(5000n, "USD");
    await expect(hold(id, 1n, "USD", "general_reserve")).rejects.toMatchObject({
      code: "refund_mismatch",
    });
  });

  it("and the reserve has its money back when the gateway refuses", async () => {
    const kenya = await programme("KE");
    const [id, refundId] = [await give(700n, "USD"), uuidV7()];
    await byHand(kenya, 700n, "USD");
    await use(kenya, 700n);
    await fillReserve(700n, "USD");
    await hold(id, 700n, "USD", "general_reserve", refundId);
    await failRefund(id, 700n, "USD", refundId);
    expect(await held("general_reserve:USD")).toBe(700n);
    await hold(id, 700n, "USD", "general_reserve");
  });
});

it("a refund of another amount than was held is set aside for a person", async () => {
  const [id, refundId] = [await give(1000n, "USD"), uuidV7()];
  await hold(id, 1000n, "USD", null, refundId);
  await expect(refund(id, 999n, "USD", refundId)).rejects.toMatchObject({
    message: expect.stringContaining("refund_mismatch") as string,
  });
});

it("over HTTP, for donation-svc", async () => {
  const id = await give(1000n, "GBP");
  const headers = {
    authorization: `Bearer ${await ledger.auth.serviceToken("donation-svc", "ledger-svc")}`,
  };
  const status = await ledger.app.inject({ url: `/gifts/${id}`, headers });
  expect(status.json()).toEqual({
    donation_id: id,
    available: wire(1000, "GBP"),
    disbursement: null,
    parts: [],
  });
  const missing = await ledger.app.inject({ url: `/gifts/${uuidV7()}`, headers });
  expect(missing.json()).toMatchObject({ code: "gift_not_found" });
  const payload = { refund_id: uuidV7(), donation_id: id, amount: wire(1000, "GBP") };
  const ask = () => ledger.app.inject({ method: "POST", url: "/refund-holds", headers, payload });
  const [first, again] = [await ask(), await ask()];
  expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
  expect(first.json()).toMatchObject({
    from_gift: wire(1000, "GBP"),
    from_reserve: wire(0, "GBP"),
  });
});

it("property: refunds and payouts at once never use the same money, and never deadlock", async () => {
  const { pool } = ledger;
  const [malawi, kenya] = [await programme("MW"), await programme("KE")];
  await fillReserve(10_000n, "GBP");
  const done = new Map<string, number>();
  const count = (what: string) => done.set(what, (done.get(what) ?? 0) + 1);
  const gifts: { id: string; amount: bigint; currency: CurrencyCode }[] = [];
  const open: { id: string; refundId: string; amount: bigint; currency: CurrencyCode }[] = [];

  const step = fc.record({
    kind: fc.constantFrom("give", "give", "auto", "hand", "use", "hold", "hold", "cover", "end"),
    amount: fc.bigInt(1n, 3000n),
    currency: fc.constantFrom<CurrencyCode>("GBP", "JPY", "USD"),
    n: fc.nat(1000),
    yes: fc.boolean(),
  });
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 10, maxLength: 40 }), async (steps) => {
      const run = async ({ kind, amount, currency, n, yes }: (typeof steps)[number]) => {
        const to = yes ? malawi : kenya;
        if (kind === "give") {
          gifts.push({ id: await give(amount, currency, IN(to.country), 1n), amount, currency });
        } else if (kind === "auto") await allocateRestricted(pool, logger);
        else if (kind === "hand") await byHand(to, amount, currency);
        else if (kind === "use") await use(to, amount);
        else if (kind === "end") {
          const [one] = open.splice(n % Math.max(open.length, 1), 1);
          if (one === undefined) return;
          const end = yes ? refund : failRefund;
          await end(one.id, one.amount, one.currency, one.refundId);
        } else {
          const gift = gifts[n % Math.max(gifts.length, 1)];
          if (gift === undefined) return;
          const refundId = uuidV7();
          await hold(
            gift.id,
            gift.amount,
            gift.currency,
            kind === "cover" ? "general_reserve" : null,
            refundId,
          );
          open.push({ ...gift, refundId });
        }
        count(kind);
      };
      await Promise.all(
        steps.map((s) =>
          run(s).catch((error: unknown) => {
            // Refusals are expected. Anything else, a deadlock included, is not.
            const { name, code } = error as Error & { code?: string };
            if (name !== "LedgerError") throw error;
            count(code ?? "");
          }),
        ),
      );
      expect(await checkBalances(pool)).toEqual({ mismatches: [], unbalancedEntries: [] });
      expect(await checkGifts(pool)).toEqual([]);
      // Clearing holds exactly the refunds under way.
      for (const currency of ["GBP", "JPY", "USD"] as const) {
        const waiting = open
          .filter((one) => one.currency === currency)
          .reduce((total, one) => total + one.amount, 0n);
        expect(await held(`refund_clearing:${currency}`, currency)).toBe(waiting);
      }
      // Gifts that are still with a programme are all its money: none was both
      // given back and paid out.
      for (const { id } of [malawi, kenya]) {
        const { rows } = await pool.query<{ total: bigint }>(
          `SELECT coalesce(sum(m.fund_amount * -sign(m.change)), 0)::bigint AS total
           FROM gift_movements m JOIN allocations a ON a.id = m.allocation_id
           WHERE a.programme_id = $1`,
          [id],
        );
        const inFund = (await held(`programme_fund:${id}`)) ?? 0n;
        const reserved = (await held(`payout_reserved:${id}`)) ?? 0n;
        expect(inFund + reserved).toBe(rows[0]?.total);
      }
    }),
    { numRuns: 25 },
  );
  for (const what of ["auto", "use", "hold", "cover", "end", "gift_disbursed"]) {
    expect(done.get(what) ?? 0, `${what}: ${JSON.stringify([...done])}`).toBeGreaterThan(0);
  }
}, 240_000);
