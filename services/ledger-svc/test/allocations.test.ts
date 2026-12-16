// Gifts become programme money (PLAN 1.8).
import {
  DonationDisputeClosedV1,
  DonationDisputedV1,
  DonationRefundedV1,
  DonationSucceededV3,
  createEvent,
  donationEvents,
  encodeEvent,
  events,
  uuidV7,
} from "@uplifta/contracts";
import { processOnce } from "@uplifta/inbox";
import { createLogger } from "@uplifta/logger";
import { money, type CurrencyCode } from "@uplifta/money";
import fc from "fast-check";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { getAccount } from "../src/accounts.ts";
import {
  allocate,
  allocateRestricted,
  openProgramme,
  startAllocator,
  type Programme,
} from "../src/allocations.ts";
import { LEDGER } from "../src/audit.ts";
import { checkBalances, checkGifts } from "../src/balance-check.ts";
import { bookDonation, type DonationEvent } from "../src/donations.ts";
import type { Restriction } from "../src/gifts.ts";
import { post } from "../src/posting.ts";
import { credit, debit, posting, startLedger, wire, type TestLedger } from "./helpers.ts";

let ledger: TestLedger;
let lines: string[] = [];
const logger = createLogger({
  service: "ledger-svc",
  destination: { write: (line: string) => lines.push(line) },
});
// Each test has the books to itself: what waits in one would be spent by another.
beforeEach(async () => {
  lines = [];
  ledger = await startLedger(inject("pgUrl"), 12);
  return async () => {
    expect(await checkBalances(ledger.pool)).toEqual({ mismatches: [], unbalancedEntries: [] });
    expect(await checkGifts(ledger.pool)).toEqual([]);
    await ledger.close();
  };
});

const ANYWHERE: Restriction = { kind: "unrestricted" };
const IN = (country: Programme["country"]): Restriction => ({ kind: "country", country });
const FOR = ({ id }: Programme): Restriction => ({ kind: "programme", programme_id: id });
const finance = { type: "user", id: "finance-1" } as const;

async function programme(country: Programme["country"]): Promise<Programme> {
  const opened = { id: uuidV7(), country };
  await openProgramme(ledger.pool, opened, LEDGER);
  return opened;
}

let offset = 0n;
const deliver = (event: DonationEvent) => {
  const definition = donationEvents.definitions.find(
    (d) => d.type === event.type && d.version === event.version,
  );
  if (definition === undefined) throw new Error("unknown event");
  return processOnce(ledger.pool, {
    consumer: "ledger-svc",
    registry: donationEvents,
    message: {
      topic: "donation.events",
      partition: 0,
      offset: offset++,
      value: JSON.stringify(encodeEvent(definition, event as never)),
      headers: {},
    },
    handler: bookDonation,
  });
};

const about = (donation_id: string) => ({
  producer: "donation-svc",
  trace_id: "0af7651916cd43dd8448eb211c80319c",
  aggregate_id: donation_id,
});
const base = (donation_id: string) => ({
  donation_id,
  donor_id: uuidV7(),
  gateway: "paypal" as const,
  gateway_reference: "X1",
});
async function give(amount: bigint, currency: CurrencyCode, restriction = ANYWHERE) {
  const id = uuidV7();
  await deliver(
    createEvent(DonationSucceededV3, {
      ...about(id),
      aggregate_version: 1,
      payload: {
        ...base(id),
        amount: money(amount, currency),
        fee: money(0n, currency),
        method: "card",
        schedule: "one_off",
        restriction,
        receipt_number: "UPL-2026-000001",
      },
    }),
  );
  return id;
}
let version = 1;
const refund = (id: string, amount: bigint, currency: CurrencyCode, refund_id = uuidV7()) =>
  deliver(
    createEvent(DonationRefundedV1, {
      ...about(id),
      aggregate_version: ++version,
      payload: {
        ...base(id),
        refund_id,
        amount: money(amount, currency),
        fee_returned: money(0n, currency),
      },
    }),
  );
const dispute = (id: string, dispute_id: string, amount: bigint, currency: CurrencyCode) =>
  deliver(
    createEvent(DonationDisputedV1, {
      ...about(id),
      aggregate_version: ++version,
      payload: { ...base(id), dispute_id, amount: money(amount, currency) },
    }),
  );
const win = (id: string, dispute_id: string, amount: bigint, currency: CurrencyCode) =>
  deliver(
    createEvent(DonationDisputeClosedV1, {
      ...about(id),
      aggregate_version: ++version,
      payload: {
        ...base(id),
        dispute_id,
        outcome: "won",
        reinstated: money(amount, currency),
      },
    }),
  );

const held = async (account: string, currency: CurrencyCode = "USD") =>
  (await getAccount(ledger.pool, account)).balances.find((b) => b.currency === currency)?.amount;
const fund = ({ id }: Programme) => held(`programme_fund:${id}`);
const left = async (id: string) => {
  const { rows } = await ledger.pool.query<{ available: bigint; allocated: bigint }>(
    "SELECT available, allocated FROM gifts WHERE donation_id = $1",
    [id],
  );
  return rows[0];
};
const byHand = (to: Programme, amount: bigint, currency: CurrencyCode, id = uuidV7()) =>
  allocate(
    ledger.pool,
    { id, programmeId: to.id, amount: money(amount, currency), reason: "Needed this month" },
    finance,
  );
const sent = async (topic: string) => {
  const { rows } = await ledger.pool.query<{ payload: unknown }>(
    "SELECT payload FROM outbox WHERE topic = $1 ORDER BY seq",
    [topic],
  );
  return rows.map(({ payload }) => events.parse(payload));
};

describe("a restricted gift goes by itself", () => {
  it("a GBP gift for Malawi lands in Malawi's fund in USD, with its rate", async () => {
    const malawi = await programme("MW");
    const kenya = await programme("KE");
    const id = await give(5000n, "GBP", IN("MW"));
    expect(await allocateRestricted(ledger.pool, logger)).toBe(1);

    // £50.00 at 0.78 pounds to the dollar.
    expect([await fund(malawi), await fund(kenya)]).toEqual([6410n, 0n]);
    expect(await held("unallocated_donations:GBP", "GBP")).toBe(0n);
    expect(await left(id)).toEqual({ available: 0n, allocated: 5000n });

    const rate = "seed:USD-GBP:2026-12-01T00:00:00.000Z";
    const { rows } = await ledger.pool.query<{ fx_rate_id: string }>(
      "SELECT fx_rate_id FROM journal_entries WHERE source_type = 'allocation'",
    );
    expect(rows).toEqual([{ fx_rate_id: rate }]);
    expect(await sent("allocation.events")).toMatchObject([
      {
        type: "allocation.made",
        payload: {
          programme_id: malawi.id,
          country: "MW",
          amount: { amount: 5000n, currency: "GBP" },
          fund_amount: { amount: 6410n, currency: "USD" },
          fx_rate_id: rate,
          gifts: [{ donation_id: id }],
        },
      },
    ]);
    expect(await allocateRestricted(ledger.pool, logger)).toBe(0);
  });

  it("to the programme it names, even when its country has two", async () => {
    const [one, two] = [await programme("KE"), await programme("KE")];
    await give(1000n, "USD", FOR(two));
    expect(await allocateRestricted(ledger.pool, logger)).toBe(1);
    expect([await fund(one), await fund(two)]).toEqual([0n, 1000n]);
  });

  it("but waits where there is a choice, or no programme yet", async () => {
    const later = { id: uuidV7(), country: "UG" } as const;
    await programme("KE");
    await programme("KE");
    await give(1000n, "USD", IN("KE"));
    await give(1000n, "USD", FOR(later));
    await give(1000n, "USD", IN("BW"));
    await give(1000n, "USD");
    expect(await allocateRestricted(ledger.pool, logger)).toBe(0);

    await openProgramme(ledger.pool, later, LEDGER);
    expect(await allocateRestricted(ledger.pool, logger)).toBe(1);
    expect(await fund(later)).toBe(1000n);
    expect(lines).toEqual([]);
  });

  it("once, when several instances look at the same moment", async () => {
    const malawi = await programme("MW");
    for (let n = 0; n < 5; n++) await give(100n, "USD", IN("MW"));
    const counts = await Promise.all(
      [1, 2, 3, 4].map(() => allocateRestricted(ledger.pool, logger)),
    );
    expect(counts.reduce((a, b) => a + b)).toBe(5);
    expect(await fund(malawi)).toBe(500n);
  });

  it("and one that cannot go does not hold up the others", async () => {
    const malawi = await programme("MW");
    // A shilling cent is worth less than a hundredth of a US cent.
    const crumb = await give(1n, "KES", IN("MW"));
    await give(100n, "USD", IN("MW"));
    expect(await allocateRestricted(ledger.pool, logger)).toBe(1);
    expect(await fund(malawi)).toBe(100n);
    expect(await left(crumb)).toEqual({ available: 1n, allocated: 0n });
    expect(lines).toEqual([]);
  });

  it("in the background, and stops when told", async () => {
    const malawi = await programme("MW");
    const allocator = startAllocator(ledger.pool, logger, 20);
    await give(700n, "USD", IN("MW"));
    await expect.poll(() => fund(malawi)).toBe(700n);
    await allocator.stop();
    await give(700n, "USD", IN("MW"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await fund(malawi)).toBe(700n);
  });
});

describe("finance allocates the rest", () => {
  it("from gifts given for the place first, then from those for anywhere, oldest first", async () => {
    const [malawi, kenya] = [await programme("MW"), await programme("KE")];
    const anywhere = [await give(300n, "USD"), await give(300n, "USD")];
    const here = await give(300n, "USD", IN("MW"));
    const elsewhere = await give(300n, "USD", IN("KE"));
    const { allocation, created } = await byHand(malawi, 400n, "USD");
    expect(created).toBe(true);
    expect(allocation).toMatchObject({ fxRateId: null, fundAmount: { amount: 400n } });
    expect(await left(here)).toEqual({ available: 0n, allocated: 300n });
    expect(await left(anywhere[0] ?? "")).toEqual({ available: 200n, allocated: 100n });
    expect(await left(anywhere[1] ?? "")).toEqual({ available: 300n, allocated: 0n });

    // Kenya's gift is not theirs to take, whoever asks.
    await expect(byHand(malawi, 501n, "USD")).rejects.toMatchObject({ code: "insufficient_funds" });
    await byHand(malawi, 500n, "USD");
    expect(await left(elsewhere)).toEqual({ available: 300n, allocated: 0n });
    expect([await fund(malawi), await fund(kenya)]).toEqual([900n, 0n]);
  });

  it("with every gift worth its own conversion, and the rest in fx_rounding", async () => {
    const malawi = await programme("MW");
    // 0.50 pounds is 64.1 cents: 64 each, but 192.3 for three.
    for (let n = 0; n < 3; n++) await give(50n, "GBP");
    const { allocation } = await byHand(malawi, 150n, "GBP");
    expect(allocation.fundAmount).toEqual(money(192n, "USD"));
    // 0.35 pounds is 44.87 cents: 45 each, but 134.6 for three.
    for (let n = 0; n < 4; n++) await give(35n, "GBP");
    expect((await byHand(malawi, 140n, "GBP")).allocation.fundAmount).toEqual(money(180n, "USD"));
    // 1.40 pounds is 179.49, so 179: one cent was booked too much.
    expect(await held("fx_rounding")).toBe(-1n);
    expect(await fund(malawi)).toBe(372n);
    expect(await held("fx_clearing")).toBe(-371n);
  });

  it("once for one id, also when it is sent twice at once, and never differently", async () => {
    const malawi = await programme("MW");
    await give(1000n, "USD");
    const id = uuidV7();
    const answers = await Promise.all([1, 2, 3, 4].map(() => byHand(malawi, 400n, "USD", id)));
    expect(answers.filter(({ created }) => created)).toHaveLength(1);
    expect(new Set(answers.map(({ allocation }) => allocation.createdAt.getTime())).size).toBe(1);
    expect(await fund(malawi)).toBe(400n);
    await expect(byHand(malawi, 401n, "USD", id)).rejects.toMatchObject({
      code: "posting_conflict",
    });
    await expect(byHand(malawi, 400n, "EUR", id)).rejects.toMatchObject({
      code: "posting_conflict",
    });
  });

  it("but not to an unknown programme, nor what is worth nothing, nor too many gifts", async () => {
    const malawi = await programme("MW");
    await give(10n, "KES");
    await expect(byHand({ id: uuidV7(), country: "MW" }, 1n, "KES")).rejects.toMatchObject({
      code: "programme_not_found",
    });
    await expect(byHand(malawi, 10n, "KES")).rejects.toMatchObject({ code: "amount_too_small" });
    // 1,001 gifts of a cent, in one go: as events they would take a minute.
    const { entry } = await post(
      ledger.pool,
      posting([
        debit("gateway_receivable:USD", 1001n, "USD"),
        credit("unallocated_donations:USD", 1001n, "USD"),
      ]),
      LEDGER,
    );
    const ids = Array.from({ length: 1001 }, () => uuidV7());
    for (const sql of [
      "INSERT INTO gifts (donation_id, currency, amount) SELECT id, 'USD', 1 FROM unnest($1::uuid[]) AS id",
      `INSERT INTO gift_movements (entry_id, donation_id, change)
       SELECT '${entry.id}', id, 1 FROM unnest($1::uuid[]) AS id`,
      "UPDATE gifts SET available = 1 WHERE donation_id = ANY ($1::uuid[])",
    ]) {
      await ledger.pool.query(sql, [ids]);
    }
    await expect(byHand(malawi, 1001n, "USD")).rejects.toMatchObject({ code: "too_many_gifts" });
    expect((await byHand(malawi, 1000n, "USD")).created).toBe(true);
  });

  it("over HTTP, with a reason that the audit trail keeps", async () => {
    const malawi = await programme("MW");
    await give(1000n, "GBP");
    await give(300n, "GBP", IN("KE"));
    await give(200n, "GBP", IN("KE"));
    const token = await ledger.auth.userContext(
      { id: "finance-1", roles: ["finance_maker"] },
      "ledger-svc",
    );
    const headers = { authorization: `Bearer ${token}` };
    const body = {
      allocation_id: uuidV7(),
      programme_id: malawi.id,
      amount: wire(780, "GBP"),
      reason: "First cycle in Nsanje",
    };
    const send = (payload: object) =>
      ledger.app.inject({ method: "POST", url: "/allocations", headers, payload });
    const [first, again] = [await send(body), await send(body)];
    expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
    expect(first.json()).toMatchObject({ fund_amount: wire(1000, "USD"), reason: body.reason });
    expect(again.json()).toEqual(first.json());
    expect((await send({ ...body, allocation_id: uuidV7(), reason: " " })).statusCode).toBe(400);

    const waiting = await ledger.app.inject({ url: "/allocations/waiting", headers });
    expect(waiting.json()).toMatchObject({
      waiting: [
        { restriction: { kind: "unrestricted" }, amount: wire(220, "GBP"), gifts: 1 },
        { restriction: { kind: "country", country: "KE" }, amount: wire(500, "GBP"), gifts: 2 },
      ],
    });
    const made = (await sent("audit.events")).filter(
      (event) => event.type === "audit.recorded" && event.payload.action === "allocation.made",
    );
    expect(made).toMatchObject([
      { payload: { actor: { type: "user", id: "finance-1" }, reason: body.reason } },
    ]);
  });
});

describe("money that is with a programme stays there (D22)", () => {
  const refused = {
    name: "PoisonMessageError",
    message: expect.stringContaining("gift_already_allocated") as string,
  };

  it("a refund is refused, though other gifts could pay for it", async () => {
    const malawi = await programme("MW");
    const spent = await give(1000n, "USD", IN("MW"));
    const other = await give(5000n, "USD");
    await allocateRestricted(ledger.pool, logger);
    await expect(refund(spent, 1000n, "USD")).rejects.toMatchObject(refused);
    expect(await left(other)).toEqual({ available: 5000n, allocated: 0n });
    expect(await held("unallocated_donations:USD")).toBe(5000n);
    expect(await fund(malawi)).toBe(1000n);
  });

  it("of a gift allocated in part, the rest can go back, and no more", async () => {
    const malawi = await programme("MW");
    const id = await give(1000n, "USD");
    await byHand(malawi, 600n, "USD");
    await expect(refund(id, 401n, "USD")).rejects.toMatchObject(refused);
    const refundId = uuidV7();
    await refund(id, 400n, "USD", refundId);
    // The same refund under another event id.
    await refund(id, 400n, "USD", refundId);
    expect(await left(id)).toEqual({ available: 0n, allocated: 600n });
  });

  it("winning a dispute that was refused does not make money", async () => {
    await programme("MW");
    const [id, disputeId] = [await give(1000n, "USD", IN("MW")), uuidV7()];
    await allocateRestricted(ledger.pool, logger);
    await expect(dispute(id, disputeId, 1000n, "USD")).rejects.toMatchObject(refused);
    await expect(win(id, disputeId, 1000n, "USD")).rejects.toMatchObject({
      message: expect.stringContaining("dispute_not_booked") as string,
    });
    expect(await held("unallocated_donations:USD")).toBe(0n);
  });

  it("nor when part of the gift had gone back before", async () => {
    const malawi = await programme("MW");
    const [id, disputeId] = [await give(1000n, "USD"), uuidV7()];
    await byHand(malawi, 600n, "USD");
    await refund(id, 400n, "USD");
    await expect(dispute(id, disputeId, 300n, "USD")).rejects.toMatchObject(refused);
    await expect(win(id, disputeId, 300n, "USD")).rejects.toMatchObject({
      message: expect.stringContaining("dispute_not_booked") as string,
    });
    expect(await left(id)).toEqual({ available: 0n, allocated: 600n });
  });

  it("nor can winning bring back more than the dispute took", async () => {
    const [id, disputeId] = [await give(1000n, "USD"), uuidV7()];
    await refund(id, 400n, "USD");
    await dispute(id, disputeId, 300n, "USD");
    await expect(win(id, disputeId, 301n, "USD")).rejects.toMatchObject({
      message: expect.stringContaining("dispute_not_booked") as string,
    });
    await win(id, disputeId, 300n, "USD");
    expect(await left(id)).toEqual({ available: 600n, allocated: 0n });
  });

  it("a disputed gift is not allocated until it is won", async () => {
    const malawi = await programme("MW");
    const [id, disputeId] = [await give(1000n, "USD", IN("MW")), uuidV7()];
    await dispute(id, disputeId, 1000n, "USD");
    expect(await allocateRestricted(ledger.pool, logger)).toBe(0);
    await win(id, disputeId, 1000n, "USD");
    expect(await allocateRestricted(ledger.pool, logger)).toBe(1);
    expect(await fund(malawi)).toBe(1000n);
  });

  it("a refund of a gift the books never saw is refused", async () => {
    await expect(refund(uuidV7(), 1n, "USD")).rejects.toMatchObject({
      message: expect.stringContaining("gift_not_found") as string,
    });
  });
});

it("a programme keeps the country it was opened for", async () => {
  const malawi = await programme("MW");
  await openProgramme(ledger.pool, malawi, LEDGER);
  await expect(
    openProgramme(ledger.pool, { ...malawi, country: "KE" }, LEDGER),
  ).rejects.toMatchObject({ code: "programme_conflict" });
});

it("the database itself refuses to let a gift grow, or to be spent twice", async () => {
  const id = await give(1000n, "USD");
  for (const set of ["available = 1001", "available = -1", "allocated = 1", "allocated = -1"]) {
    await expect(
      ledger.pool.query(`UPDATE gifts SET ${set} WHERE donation_id = $1`, [id]),
    ).rejects.toMatchObject({ code: "23514" });
  }
  for (const sql of [
    "UPDATE gifts SET amount = 1",
    "DELETE FROM gifts",
    "UPDATE gift_movements SET change = 1",
    "DELETE FROM allocations",
    "UPDATE programmes SET country = 'KE'",
  ]) {
    await expect(ledger.pool.query(sql)).rejects.toMatchObject({ code: "42501" });
  }
});

it("property: whatever happens at once, no cent is lost and no restriction is broken", async () => {
  const { pool } = ledger;
  const malawi = await programme("MW");
  const programmes = [malawi, await programme("KE"), await programme("KE"), await programme("UG")];
  const pick = (n: number) => programmes[n % programmes.length] ?? malawi;
  const done = new Map<string, number>();
  const count = (what: string) => done.set(what, (done.get(what) ?? 0) + 1);

  // Kept from round to round, so that some are with a programme already.
  const gifts: { id: string; amount: bigint; currency: CurrencyCode }[] = [];

  const step = fc.record({
    kind: fc.constantFrom("give", "give", "refund", "dispute", "auto", "hand", "hand"),
    amount: fc.bigInt(1n, 5000n),
    currency: fc.constantFrom<CurrencyCode>("GBP", "JPY", "USD", "KES"),
    n: fc.nat(1000),
    restriction: fc.nat(4),
  });
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 10, maxLength: 40 }), async (steps) => {
      const run = async ({ kind, amount, currency, n, restriction }: (typeof steps)[number]) => {
        const target = gifts[n % Math.max(gifts.length, 1)];
        if (kind === "give") {
          const where = [ANYWHERE, ANYWHERE, IN("MW"), IN("KE"), FOR(pick(n))][restriction];
          gifts.push({ id: await give(amount, currency, where), amount, currency });
        } else if (kind === "auto") {
          await allocateRestricted(pool, logger);
        } else if (kind === "hand") {
          await byHand(pick(n), amount, currency);
        } else if (target !== undefined) {
          const part = (target.amount + 1n) / 2n;
          if (kind === "refund") await refund(target.id, part, target.currency);
          else {
            const disputeId = uuidV7();
            await dispute(target.id, disputeId, part, target.currency);
            await win(target.id, disputeId, part, target.currency);
          }
        }
        count(kind);
      };
      await Promise.all(
        steps.map((s) =>
          run(s).catch((error: unknown) => {
            // Refusals are expected. Anything else, a deadlock included, is not.
            const { name, message, code } = error as Error & { code?: string };
            if (name !== "LedgerError" && name !== "PoisonMessageError") throw error;
            count(name === "LedgerError" ? (code ?? "") : (message.split(": ")[1] ?? ""));
          }),
        ),
      );

      expect(await checkBalances(pool)).toEqual({ mismatches: [], unbalancedEntries: [] });
      expect(await checkGifts(pool)).toEqual([]);
    }),
    { numRuns: 25 },
  );
  expect(lines).toEqual([]);

  const { rows: astray } = await pool.query(
    `SELECT FROM gift_movements m JOIN gifts g USING (donation_id)
     JOIN allocations a ON a.id = m.allocation_id JOIN programmes p ON p.id = a.programme_id
     WHERE g.programme_id <> p.id OR g.country <> p.country`,
  );
  expect(astray).toEqual([]);
  // Each fund holds what its gifts were worth, one by one.
  for (const p of programmes) {
    const { rows } = await pool.query<{ total: bigint }>(
      `SELECT coalesce(sum(m.fund_amount), 0)::bigint AS total FROM gift_movements m
       JOIN allocations a ON a.id = m.allocation_id WHERE a.programme_id = $1`,
      [p.id],
    );
    expect(await fund(p)).toBe(rows[0]?.total);
  }
  for (const what of ["give", "auto", "hand", "insufficient_funds", "gift_already_allocated"]) {
    expect(done.get(what) ?? 0, `${what}: ${JSON.stringify([...done])}`).toBeGreaterThan(0);
  }
}, 120_000);
