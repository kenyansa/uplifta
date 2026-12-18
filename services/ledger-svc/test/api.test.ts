import type { ServiceName } from "@uplifta/auth";
import { LedgerEntryPostedV1, events, uuidV7 } from "@uplifta/contracts";
import { withTransaction } from "@uplifta/db";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { LEDGER } from "../src/audit.ts";
import { programmeAccounts, openAccounts, payoutReserved, programmeFund } from "../src/chart.ts";
import { post, postEntry } from "../src/posting.ts";
import { credit, debit, posting, startLedger, wire, type TestLedger } from "./helpers.ts";

let ledger: TestLedger;
beforeAll(async () => {
  ledger = await startLedger(inject("pgUrl"), 60);
});
afterAll(() => ledger.close());

const USD_KES = "seed:USD-KES:2026-12-01T00:00:00.000Z"; // 130.25
const USD_GBP = "seed:USD-GBP:2026-12-01T00:00:00.000Z"; // 0.78

/** Calls the ledger as the service that may: see access.test.ts for who may what. */
const call = async (
  caller: ServiceName,
  method: "GET" | "POST" | "PUT",
  url: string,
  payload?: object,
) =>
  ledger.app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${await ledger.auth.serviceToken(caller, "ledger-svc")}` },
    ...(payload === undefined ? {} : { payload }),
  });
const CALLERS: Record<string, ServiceName> = {
  postings: "recon-svc",
  funds: "payout-svc",
  programmes: "registry-svc",
};
const send = (method: "POST" | "PUT", url: string, payload?: object) =>
  call(CALLERS[url.split("/")[1] ?? ""] ?? "api-gateway", method, url, payload);
const read = (url: string) => call("payout-svc", "GET", url);

async function balance(account: string, currency = "USD"): Promise<bigint> {
  const response = await read(`/accounts/${account}`);
  const { balances } = response.json<{ balances: { amount_minor: string; currency: string }[] }>();
  const found = balances.find((b) => b.currency === currency);
  if (found === undefined) throw new Error(`${account} is not open in ${currency}`);
  return BigInt(found.amount_minor);
}

/** A programme whose fund holds this many cents. */
async function programme(cents: bigint): Promise<string> {
  const id = uuidV7();
  await openAccounts(ledger.pool, programmeAccounts(id), LEDGER);
  if (cents > 0n) {
    await post(
      ledger.pool,
      posting([debit("bank_cash:USD", cents, "USD"), credit(programmeFund(id), cents, "USD")]),
      LEDGER,
    );
  }
  return id;
}

const eventsFor = async (entryId: string) => {
  const { rows } = await ledger.pool.query<{ topic: string; payload: unknown }>(
    "SELECT topic, payload FROM outbox WHERE message_key = $1 AND topic = 'ledger.entries'",
    [entryId],
  );
  return rows;
};

describe("POST /postings", () => {
  const gift = (sourceId: string, amount = 5000) => ({
    source_type: "donation",
    source_id: sourceId,
    posting_kind: "received",
    lines: [
      { account: "gateway_receivable:GBP", side: "debit", amount: wire(amount, "GBP") },
      { account: "fx_gain_loss", side: "credit", amount: wire(amount, "GBP") },
    ],
  });

  it("books the entry, its balances and its event together", async () => {
    const before = await balance("fx_gain_loss", "GBP");
    const response = await send("POST", "/postings", gift(uuidV7()));
    expect(response.statusCode).toBe(201);
    const entry = response.json<{ entry_id: string; lines: unknown }>();
    expect(entry).toMatchObject({ source_type: "donation", fx_rate_id: null });
    expect(await balance("fx_gain_loss", "GBP")).toBe(before + 5000n);

    const [event, ...more] = await eventsFor(entry.entry_id);
    expect(more).toEqual([]);
    expect(event?.topic).toBe(LedgerEntryPostedV1.topic);
    expect(events.parse(event?.payload)).toMatchObject({
      type: "ledger.entry.posted",
      aggregate_id: entry.entry_id,
      payload: { entry_id: entry.entry_id, posting_kind: "received" },
    });
  });

  it("answers a repeat with the same entry, and books nothing", async () => {
    const body = gift(uuidV7());
    const first = await send("POST", "/postings", body);
    const before = await balance("fx_gain_loss", "GBP");
    const again = await send("POST", "/postings", body);
    expect([first.statusCode, again.statusCode]).toEqual([201, 200]);
    expect(again.json()).toEqual(first.json());
    expect(await balance("fx_gain_loss", "GBP")).toBe(before);
    expect(await eventsFor(first.json<{ entry_id: string }>().entry_id)).toHaveLength(1);
  });

  it("books once when the same posting arrives many times at once", async () => {
    const body = gift(uuidV7());
    const before = await balance("fx_gain_loss", "GBP");
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => send("POST", "/postings", body)),
    );
    expect(responses.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.statusCode === 200)).toHaveLength(19);
    expect(new Set(responses.map((r) => r.json<{ entry_id: string }>().entry_id)).size).toBe(1);
    expect(await balance("fx_gain_loss", "GBP")).toBe(before + 5000n);
  });

  it("refuses a different entry under the same key", async () => {
    const id = uuidV7();
    await send("POST", "/postings", gift(id));
    const other = await send("POST", "/postings", gift(id, 5001));
    expect(other.statusCode).toBe(409);
    expect(other.json()).toMatchObject({ code: "posting_conflict" });
  });

  it("refuses unbalanced lines, unknown accounts and reserved money, and writes nothing", async () => {
    const unbalanced = gift(uuidV7());
    unbalanced.lines.pop();
    expect((await send("POST", "/postings", unbalanced)).statusCode).toBe(400);

    const id = uuidV7();
    const unknown = gift(id);
    unknown.lines[0] = {
      account: "gateway_receivable:XYZ",
      side: "debit",
      amount: wire(5000, "GBP"),
    };
    const response = await send("POST", "/postings", unknown);
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: "unknown_account" });
    // The key is free again, because the whole transaction rolled back.
    expect((await send("POST", "/postings", gift(id))).statusCode).toBe(201);

    const programmeId = await programme(0n);
    const reserved = gift(uuidV7());
    reserved.lines[0] = {
      account: payoutReserved(programmeId),
      side: "debit",
      amount: wire(5000, "GBP"),
    };
    expect((await send("POST", "/postings", reserved)).json()).toMatchObject({
      code: "reserved_account",
    });
  });

  it("refuses to take a fund below zero (LED-6)", async () => {
    const id = await programme(100n);
    const response = await send("POST", "/postings", {
      source_type: "test",
      source_id: uuidV7(),
      posting_kind: "test",
      lines: [
        { account: programmeFund(id), side: "debit", amount: wire(101, "USD") },
        { account: "bank_cash:USD", side: "credit", amount: wire(101, "USD") },
      ],
    });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: "insufficient_funds" });
    expect(await balance(programmeFund(id))).toBe(100n);
  });

  it("joins the caller's transaction, so a consumer's posting rolls back with it", async () => {
    const entry = posting([
      debit("gateway_receivable:EUR", 1n, "EUR"),
      credit("unallocated_donations:EUR", 1n, "EUR"),
    ]);
    const attempt = withTransaction(ledger.pool, async (client) => {
      await postEntry(client, entry, LEDGER);
      throw new Error("the consumer failed");
    });
    await expect(attempt).rejects.toThrow("the consumer failed");
    expect((await post(ledger.pool, entry, LEDGER)).created).toBe(true);
  });
});

describe("conversions (LED-4)", () => {
  // £50.00 at 0.78 pounds to the dollar is $64.10.
  const convertGift = (programmeId: string, cents: bigint, rate: string | null) =>
    post(
      ledger.pool,
      posting(
        [
          debit("unallocated_donations:GBP", 5000n, "GBP"),
          credit("fx_clearing", 5000n, "GBP"),
          debit("fx_clearing", cents, "USD"),
          credit(programmeFund(programmeId), cents, "USD"),
        ],
        rate,
      ),
      LEDGER,
    );

  beforeAll(async () => {
    await post(
      ledger.pool,
      posting([
        debit("gateway_receivable:GBP", 100_000n, "GBP"),
        credit("unallocated_donations:GBP", 100_000n, "GBP"),
      ]),
      LEDGER,
    );
  });

  it("book at the recorded rate", async () => {
    const id = await programme(0n);
    const { entry } = await convertGift(id, 6410n, USD_GBP);
    expect(entry.fxRateId).toBe(USD_GBP);
    expect(await balance(programmeFund(id))).toBe(6410n);
  });

  it("are refused when the amounts, the rate or the pair is wrong", async () => {
    const id = await programme(0n);
    await expect(convertGift(id, 6500n, USD_GBP)).rejects.toMatchObject({
      code: "invalid_conversion",
    });
    await expect(convertGift(id, 6410n, USD_KES)).rejects.toMatchObject({
      code: "invalid_conversion",
    });
    await expect(convertGift(id, 6410n, null)).rejects.toMatchObject({
      code: "invalid_conversion",
    });
    await expect(convertGift(id, 6410n, "nope")).rejects.toMatchObject({ code: "unknown_fx_rate" });
    expect(await balance(programmeFund(id))).toBe(0n);
  });

  it("cannot be dodged by posting to fx_clearing in one currency", async () => {
    const id = await programme(0n);
    await expect(
      post(
        ledger.pool,
        posting([debit("fx_clearing", 100n, "USD"), credit(programmeFund(id), 100n, "USD")]),
        LEDGER,
      ),
    ).rejects.toMatchObject({ code: "invalid_conversion" });
    await post(
      ledger.pool,
      posting([debit("fx_clearing", 100n, "USD"), credit("fx_gain_loss", 100n, "USD")]),
      LEDGER,
    );
  });
});

describe("reserve, settle, release (LED-5)", () => {
  const reserve = (programmeId: string, cents: bigint, reservationId = uuidV7()) =>
    send("POST", "/funds/reserve", {
      reservation_id: reservationId,
      programme_id: programmeId,
      amount: wire(cents, "USD"),
    });
  const release = (programmeId: string, cents: bigint, attemptId = uuidV7()) =>
    send("POST", "/funds/release", {
      attempt_id: attemptId,
      programme_id: programmeId,
      amount: wire(cents, "USD"),
    });
  const settle = (programmeId: string, cents: bigint, kes: bigint, attemptId = uuidV7()) =>
    send("POST", "/funds/settle", {
      attempt_id: attemptId,
      programme_id: programmeId,
      reserved: wire(cents, "USD"),
      rail: "mpesa-ke",
      paid: wire(kes, "KES"),
      fx_rate_id: USD_KES,
    });

  beforeAll(async () => {
    await post(
      ledger.pool,
      posting([
        debit("rail_float:mpesa-ke:KES", 100_000_000n, "KES"),
        credit("unallocated_donations:KES", 100_000_000n, "KES"),
      ]),
      LEDGER,
    );
  });

  it("50 parallel reservations against one fund never overdraw it", async () => {
    const id = await programme(2050n); // enough for 20 of them
    const responses = await Promise.all(Array.from({ length: 50 }, () => reserve(id, 100n)));
    expect(responses.filter((r) => r.statusCode === 201)).toHaveLength(20);
    const refused = responses.filter((r) => r.statusCode !== 201);
    expect(refused.map((r) => r.json<{ code: string }>().code)).toEqual(
      Array.from({ length: 30 }, () => "insufficient_funds"),
    );
    expect(await balance(programmeFund(id))).toBe(50n);
    expect(await balance(payoutReserved(id))).toBe(2000n);
  });

  it("settling pays from the float at the batch's rate", async () => {
    const id = await programme(10_000n);
    await reserve(id, 10_000n);
    const float = await balance("rail_float:mpesa-ke:KES", "KES");
    // KES 3,000.00 at 130.25 is $23.03.
    expect((await settle(id, 2303n, 300_000n)).statusCode).toBe(201);
    expect(await balance(payoutReserved(id))).toBe(7697n);
    expect(await balance("rail_float:mpesa-ke:KES", "KES")).toBe(float - 300_000n);
  });

  it("books a one-cent difference to fx_rounding, and refuses a bigger one", async () => {
    const id = await programme(10_000n);
    await reserve(id, 10_000n);
    const rounding = await balance("fx_rounding");
    expect((await settle(id, 2304n, 300_000n)).statusCode).toBe(201);
    expect(await balance("fx_rounding")).toBe(rounding + 1n);
    expect((await settle(id, 2302n, 300_000n)).statusCode).toBe(201);
    expect(await balance("fx_rounding")).toBe(rounding);
    const wrong = await settle(id, 2305n, 300_000n);
    expect(wrong.statusCode).toBe(422);
    expect(wrong.json()).toMatchObject({ code: "reserved_amount_mismatch" });
    expect(await balance(payoutReserved(id))).toBe(10_000n - 2304n - 2302n);
  });

  it("releasing returns the money to the fund", async () => {
    const id = await programme(500n);
    await reserve(id, 500n);
    expect((await release(id, 200n)).statusCode).toBe(201);
    expect(await balance(programmeFund(id))).toBe(200n);
    expect((await release(id, 301n)).json()).toMatchObject({ code: "insufficient_funds" });
  });

  it("an attempt ends once: never both settled and released", async () => {
    const id = await programme(10_000n);
    await reserve(id, 10_000n);
    const attempt = uuidV7();
    const outcomes = await Promise.all([
      settle(id, 2303n, 300_000n, attempt),
      release(id, 2303n, attempt),
      settle(id, 2303n, 300_000n, attempt),
      release(id, 2303n, attempt),
    ]);
    expect(outcomes.map((r) => r.statusCode).sort()).toEqual([200, 201, 409, 409]);
    expect(await balance(payoutReserved(id))).toBe(7697n);
  });

  const settleMany = (programmeId: string, payments: [string, bigint][]) =>
    send("POST", "/funds/settle-many", {
      programme_id: programmeId,
      rail: "mpesa-ke",
      fx_rate_id: USD_KES,
      payments: payments.map(([attempt, cents]) => ({
        attempt_id: attempt,
        reserved: wire(cents, "USD"),
        paid: wire(300_000n, "KES"),
      })),
    });

  it("settles many together as it would have one by one, and again without effect", async () => {
    const id = await programme(10_000n);
    await reserve(id, 10_000n);
    const [a, b, c] = [uuidV7(), uuidV7(), uuidV7()];
    const [float, rounding] = [
      await balance("rail_float:mpesa-ke:KES", "KES"),
      await balance("fx_rounding"),
    ];
    const alone = await settle(id, 2303n, 300_000n, a);
    // One of them is booked already, one has a cent of rounding.
    const payments: [string, bigint][] = [
      [c, 2304n],
      [a, 2303n],
      [b, 2303n],
    ];
    const first = await settleMany(id, payments);
    expect(first.statusCode).toBe(201);
    const { entries } = first.json<{ entries: { attempt_id: string; entry_id: string }[] }>();
    expect(entries.map((entry) => entry.attempt_id)).toEqual([c, a, b]);
    expect(entries[1]?.entry_id).toBe(alone.json<{ entry_id: string }>().entry_id);
    const again = await settleMany(id, payments);
    expect([again.statusCode, again.json()]).toEqual([200, { entries }]);
    expect((await settle(id, 2303n, 300_000n, b)).json()).toMatchObject({
      entry_id: entries[2]?.entry_id,
    });
    expect(await balance(payoutReserved(id))).toBe(10_000n - 2303n - 2303n - 2304n);
    expect(await balance("rail_float:mpesa-ke:KES", "KES")).toBe(float - 900_000n);
    expect(await balance("fx_rounding")).toBe(rounding + 1n);

    // An event and an audit record for each, as for any entry.
    const { rows } = await ledger.pool.query<{ event_type: string; count: number }>(
      `SELECT event_type, count(*)::integer AS count FROM outbox
        WHERE message_key = ANY ($1) GROUP BY event_type ORDER BY event_type`,
      [entries.map((entry) => entry.entry_id)],
    );
    expect(rows).toEqual([
      { event_type: "audit.recorded", count: 3 },
      { event_type: "ledger.entry.posted", count: 3 },
    ]);
  });

  it("books none of them if one is refused", async () => {
    const id = await programme(10_000n);
    await reserve(id, 5000n);
    const released = uuidV7();
    expect((await release(id, 100n, released)).statusCode).toBe(201);
    const refusals: [string, [string, bigint][]][] = [
      [
        "reserved_amount_mismatch",
        [
          [uuidV7(), 2303n],
          [uuidV7(), 2305n],
        ],
      ],
      [
        "posting_conflict",
        [
          [uuidV7(), 2303n],
          [released, 2303n],
        ],
      ],
      [
        "insufficient_funds",
        [
          [uuidV7(), 2303n],
          [uuidV7(), 2303n],
          [uuidV7(), 2303n],
        ],
      ],
    ];
    for (const [code, payments] of refusals) {
      expect((await settleMany(id, payments)).json(), code).toMatchObject({ code });
    }
    const twice = uuidV7();
    expect(
      (
        await settleMany(id, [
          [twice, 2303n],
          [twice, 2303n],
        ])
      ).statusCode,
    ).toBe(400);
    expect((await settleMany(id, [])).statusCode).toBe(400);
    expect(await balance(payoutReserved(id))).toBe(4900n);
  });

  it("the same payments in groups and alone, all at once, are booked once each", async () => {
    const id = await programme(100_000n);
    await reserve(id, 100_000n);
    const all = Array.from({ length: 20 }, (): [string, bigint] => [uuidV7(), 2303n]);
    const responses = await Promise.all([
      settleMany(id, all),
      settleMany(id, all.toReversed()),
      settleMany(id, all.slice(5, 15)),
      ...all.map(([attempt, cents]) => settle(id, cents, 300_000n, attempt)),
    ]);
    expect(responses.every(({ statusCode }) => statusCode === 200 || statusCode === 201)).toBe(
      true,
    );
    expect(await balance(payoutReserved(id))).toBe(100_000n - 20n * 2303n);
  });

  it("refuses a rail that has no float in that currency", async () => {
    const id = await programme(10_000n);
    await reserve(id, 10_000n);
    const response = await send("POST", "/funds/settle", {
      attempt_id: uuidV7(),
      programme_id: id,
      reserved: wire(2303, "USD"),
      rail: "mtn-ug",
      paid: wire(300_000, "KES"),
      fx_rate_id: USD_KES,
    });
    expect(response.json()).toMatchObject({ status: 422, code: "unknown_account" });
  });
});

describe("accounts", () => {
  it("opens a programme's accounts, once", async () => {
    const id = uuidV7();
    const first = await send("PUT", `/programmes/${id}/accounts`, { country: "MW" });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({
      accounts: [programmeFund(id), payoutReserved(id)].map((code) => ({
        code,
        type: "liability",
        normal_side: "credit",
        balances: [wire(0, "USD")],
      })),
    });
    expect((await send("PUT", `/programmes/${id}/accounts`, { country: "MW" })).json()).toEqual(
      first.json(),
    );
  });

  it("answers 404 for an account that is not open", async () => {
    const response = await read("/accounts/bank_cash:XYZ");
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ code: "account_not_found" });
  });

  it("gives a statement whose running balance follows the lines, page by page", async () => {
    const id = await programme(1000n);
    const fund = programmeFund(id);
    const reservations: string[] = [];
    for (const cents of [100n, 200n, 300n]) {
      const response = await send("POST", "/funds/reserve", {
        reservation_id: uuidV7(),
        programme_id: id,
        amount: wire(cents, "USD"),
      });
      reservations.push(response.json<{ entry_id: string }>().entry_id);
    }
    interface Page {
      opening_balance: unknown;
      closing_balance: unknown;
      lines: { entry_id: string; posted_at: string; balance: { amount_minor: string } }[];
      next_cursor: string | null;
    }
    const get = async (query: string) =>
      (await read(`/accounts/${fund}/statement?currency=USD&${query}`)).json<Page>();

    const all = await get("");
    expect(all).toMatchObject({
      opening_balance: wire(0, "USD"),
      closing_balance: wire(400, "USD"),
      next_cursor: null,
    });
    expect(all.lines.map((l) => l.balance.amount_minor)).toEqual(["1000", "900", "700", "400"]);

    const first = await get("limit=3");
    expect(first.lines).toEqual(all.lines.slice(0, 3));
    const second = await get(`limit=3&cursor=${first.next_cursor ?? ""}`);
    expect(second.lines).toEqual(all.lines.slice(3));
    expect(second.next_cursor).toBeNull();

    // The entry's time is cut to milliseconds, so this starts just before it.
    const from = all.lines[2]?.posted_at ?? "";
    const part = await get(`from=${from}`);
    expect(part.lines.map((l) => l.entry_id)).toEqual(reservations.slice(1));
    expect(part).toMatchObject({
      opening_balance: wire(900, "USD"),
      closing_balance: wire(400, "USD"),
    });
    const earlier = await get(`to=${from}`);
    expect(earlier).toMatchObject({ closing_balance: wire(900, "USD") });
    expect(earlier.lines).toHaveLength(2);
  });

  it("lists every account, and shows an entry with both its sides", async () => {
    const id = await programme(700n);
    const context = await ledger.auth.userContext({ roles: ["auditor"] }, "ledger-svc");
    const explore = (url: string) =>
      ledger.app.inject({ url, headers: { authorization: `Bearer ${context}` } });

    const { accounts } = (await explore("/accounts")).json<{ accounts: { code: string }[] }>();
    const codes = accounts.map(({ code }) => code);
    expect(codes).toEqual([...new Set(codes)]);
    expect(accounts).toContainEqual({
      code: programmeFund(id),
      type: "liability",
      normal_side: "credit",
      balances: [wire(700, "USD")],
    });
    const clearing = accounts.find(({ code }) => code === "fx_clearing");
    expect(clearing).toEqual((await read("/accounts/fx_clearing")).json());

    const reserved = await send("POST", "/funds/reserve", {
      reservation_id: uuidV7(),
      programme_id: id,
      amount: wire(300, "USD"),
    });
    const entry = reserved.json<{ entry_id: string }>();
    expect((await explore(`/entries/${entry.entry_id}`)).json()).toEqual(entry);
    expect((await explore(`/entries/${uuidV7()}`)).statusCode).toBe(404);
  });

  it("refuses a malformed cursor, and a currency the account is not open in", async () => {
    const url = "/accounts/bank_cash:GBP/statement";
    expect((await read(`${url}?currency=GBP&cursor=x`)).statusCode).toBe(400);
    expect((await read(`${url}?currency=USD`)).statusCode).toBe(404);
  });
});

describe("fx rates", () => {
  it("gives the latest rate in either direction, under one id", async () => {
    const there = (await read("/fx-rates/latest?from=USD&to=KES")).json<object>();
    const back = (await read("/fx-rates/latest?from=KES&to=USD")).json<object>();
    expect(there).toMatchObject({ rate_id: USD_KES, numerator: "521", denominator: "4" });
    expect(back).toMatchObject({ rate_id: USD_KES, numerator: "4", denominator: "521" });
    const byId = await read(`/fx-rates/${encodeURIComponent(USD_KES)}`);
    expect(byId.json()).toEqual(there);
  });

  it("answers 404 when there is none", async () => {
    expect((await read("/fx-rates/latest?from=GBP&to=KES")).statusCode).toBe(404);
    expect((await read("/fx-rates/nope")).statusCode).toBe(404);
  });
});
