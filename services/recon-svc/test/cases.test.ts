// Settling exceptions (D37, D38), against the real ledger: taken by one,
// adjusted by two, every step audited, and the books balanced afterwards.
import type { AddressInfo } from "node:net";
import type { Role } from "@uplifta/auth";
import { createTestAuth, type TestAuth } from "@uplifta/auth/testing";
import { uuidV7 } from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { money } from "@uplifta/money";
import type { App } from "@uplifta/service";
import { createTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { LEDGER } from "../../ledger-svc/src/audit.ts";
import { checkBalances } from "../../ledger-svc/src/balance-check.ts";
import { post } from "../../ledger-svc/src/posting.ts";
import {
  credit,
  debit,
  posting,
  startLedger,
  type TestLedger,
} from "../../ledger-svc/test/helpers.ts";
import { buildApp } from "../src/app.ts";
import { adjustmentLines } from "../src/cases.ts";
import { matchDay } from "../src/match.ts";
import { httpLedger, type Ledger } from "../src/peers.ts";
import { migrationSets } from "../src/server.ts";
import { ingest } from "../src/statements.ts";
import { KES, MPESA, lineOf, pay, railsWriting } from "./sides.ts";

let pool: Pool;
let auth: TestAuth;
let app: App;
let books: TestLedger;
let ledger: Ledger;
/** How often the ledger was asked to post. */
let posts = 0;

const FLOAT = "rail_float:mpesa-ke:KES";
const maker: Who = { id: "mary", roles: ["finance_maker"] };
const other: Who = { id: "mo", roles: ["finance_maker"] };
const approver: Who = { id: "abel", roles: ["finance_approver"] };
const auditor: Who = { id: "aud", roles: ["auditor"] };
interface Who {
  id: string;
  roles: readonly Role[];
}

beforeAll(async () => {
  books = await startLedger(inject("pgUrl"), 10);
  await books.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = books.app.server.address() as AddressInfo;
  const real = httpLedger({
    baseUrl: `http://127.0.0.1:${String(port)}`,
    token: () => books.auth.serviceToken("recon-svc", "ledger-svc"),
  });
  ledger = {
    latestRate: (from, to) => real.latestRate(from, to),
    post: (entry) => {
      posts++;
      return real.post(entry);
    },
  };
  const url = await createTestDatabase(inject("pgUrl"), "recon_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "recon-cases-test", max: 10 });
  auth = await createTestAuth();
  app = buildApp({
    version: "test",
    logger: createLogger({ service: "recon-svc", level: "silent" }),
    pool,
    authenticate: auth.authenticatorOf("recon-svc"),
    ledger,
    statements: railsWriting(new Map()).statements,
  });
});
afterAll(async () => {
  await app.close();
  await pool.end();
  await books.close();
});
beforeEach(async () => {
  posts = 0;
  await pool.query(
    `TRUNCATE recon_adjustments, recon_cases, day_matches, rail_statement_lines, statements,
              ledger_closings, payment_attempts, payments, outbox`,
  );
});

async function call(who: Who, method: "GET" | "POST", url: string, payload?: object) {
  const token = await auth.userContext(who, "recon-svc");
  const response = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { payload }),
  });
  return { status: response.statusCode, body: response.json<Record<string, unknown>>() };
}
interface Case {
  case_id: string;
  version: number;
  status: string;
  adjustments: { adjustment_id: string }[];
}
const asCase = (body: unknown) => body as Case;

const DAY = "2027-01-15";
/** A payment the rail paid twice: a loss of one payment, in shillings. */
async function paidTwice(): Promise<Case> {
  const twice = await pay(pool, new Date("2027-01-15T07:00:00Z"));
  const days = new Map([[`mpesa-ke ${DAY}`, [lineOf(twice), lineOf(twice, { railId: "RAGAIN" })]]]);
  await ingest(pool, railsWriting(days).statements, "mpesa-ke", DAY);
  await matchDay(pool, "mpesa-ke", DAY, MPESA.statementDay(DAY));
  const { body } = await call(maker, "GET", "/cases?status=open");
  const [found] = (body as { cases: Case[] }).cases;
  if (found === undefined) throw new Error("no case");
  return found;
}

async function balance(account: string): Promise<bigint> {
  const { rows } = await books.pool.query<{ balance: bigint }>(
    "SELECT balance FROM account_balances WHERE account_code = $1",
    [account],
  );
  return rows[0]?.balance ?? 0n;
}

const audits = async () =>
  (
    await pool.query<{ action: string; actor: string }>(
      `SELECT payload->'payload'->>'action' AS action, payload->'payload'->'actor'->>'id' AS actor
         FROM outbox WHERE topic = 'audit.events' ORDER BY seq`,
    )
  ).rows;

/** What Insights was told of cases (D45), in order. */
const told = async () =>
  (
    await pool.query<{ status: string; resolution: string | null; version: number }>(
      `SELECT payload->'payload'->>'status' AS status,
              payload->'payload'->>'resolution' AS resolution,
              (payload->>'aggregate_version')::int AS version
         FROM outbox WHERE event_type = 'recon.case_changed' ORDER BY seq`,
    )
  ).rows;

describe("a case", () => {
  it("is taken by one person, who owns it", async () => {
    const found = await paidTwice();
    const taken = await call(maker, "POST", `/cases/${found.case_id}/take`, { version: 1 });
    expect(taken).toMatchObject({ status: 200, body: { status: "taken", owner: "mary" } });
    const again = await call(other, "POST", `/cases/${found.case_id}/take`, { version: 2 });
    expect(again).toMatchObject({ status: 409, body: { code: "already_taken" } });
    const explained = await call(other, "POST", `/cases/${found.case_id}/explain`, {
      reason: "The rail reversed the second one.",
      version: 2,
    });
    expect(explained).toMatchObject({ status: 403, body: { code: "not_your_case" } });
    expect(
      await call(auditor, "POST", `/cases/${found.case_id}/take`, { version: 2 }),
    ).toMatchObject({ status: 403 });
  });

  it("is settled by its owner without money, with a reason", async () => {
    const found = await paidTwice();
    await call(maker, "POST", `/cases/${found.case_id}/take`, { version: 1 });
    const stale = await call(maker, "POST", `/cases/${found.case_id}/explain`, {
      reason: "The rail reversed the second one.",
      version: 1,
    });
    expect(stale).toMatchObject({ status: 409, body: { code: "case_changed" } });
    const done = await call(maker, "POST", `/cases/${found.case_id}/explain`, {
      reason: "The rail reversed the second one.",
      version: 2,
    });
    expect(done).toMatchObject({
      status: 200,
      body: {
        status: "resolved",
        resolution: "explained",
        reason: "The rail reversed the second one.",
      },
    });
    expect((await audits()).map(({ action }) => action)).toEqual([
      "recon_case.opened",
      "recon_case.taken",
      "recon_case.explained",
    ]);
    expect(posts).toBe(0);
    expect(await told()).toEqual([
      { status: "open", resolution: null, version: 1 },
      { status: "taken", resolution: null, version: 2 },
      { status: "resolved", resolution: "explained", version: 3 },
    ]);
  });

  it("is adjusted by two people, and the ledger stays balanced", async () => {
    // The float holds what the rail paid out of it, and then some.
    const amount = KES(3000n);
    await post(
      books.pool,
      posting([
        debit(FLOAT, 3n * amount.amount, "KES"),
        credit("general_reserve:KES", 3n * amount.amount, "KES"),
      ]),
      LEDGER,
    );
    const [float, reserve] = [await balance(FLOAT), await balance("general_reserve:KES")];
    const found = await paidTwice();
    await call(maker, "POST", `/cases/${found.case_id}/take`, { version: 1 });
    const loss = {
      direction: "loss",
      amount: { amount_minor: "300000", currency: "KES" },
      reason: "The rail paid it twice and will not give it back.",
      version: 2,
    };
    // Only its owner proposes, and only a maker; in the case's currency.
    expect(await call(approver, "POST", `/cases/${found.case_id}/adjustments`, loss)).toMatchObject(
      {
        status: 403,
      },
    );
    expect(
      await call(maker, "POST", `/cases/${found.case_id}/adjustments`, {
        ...loss,
        amount: { amount_minor: "500", currency: "USD" },
      }),
    ).toMatchObject({ status: 422, body: { code: "wrong_currency" } });
    const proposed = await call(maker, "POST", `/cases/${found.case_id}/adjustments`, loss);
    expect(proposed).toMatchObject({ status: 201, body: { status: "taken" } });
    const [adjustment] = asCase(proposed.body).adjustments;
    const decide = `/adjustments/${adjustment?.adjustment_id ?? ""}/decisions`;
    const yes = { decision: "approve", reason: "Seen the rail's statement, both lines." };

    // Not the one who proposed it, and not a maker; nothing is posted.
    expect(
      await call({ id: "mary", roles: ["finance_maker", "finance_approver"] }, "POST", decide, yes),
    ).toMatchObject({ status: 403, body: { code: "same_person" } });
    // Nor an admin who was given the approver's role as well (§5.4).
    expect(
      await call({ id: "root", roles: ["admin", "finance_approver"] }, "POST", decide, yes),
    ).toMatchObject({ status: 403, body: { code: "admins_cannot_approve" } });
    expect(await call(other, "POST", decide, yes)).toMatchObject({ status: 403 });
    expect(posts).toBe(0);

    const approved = await call(approver, "POST", decide, yes);
    expect(approved).toMatchObject({
      status: 200,
      body: { status: "resolved", resolution: "adjusted", adjustments: [{ status: "approved" }] },
    });
    expect(await call(approver, "POST", decide, yes)).toMatchObject({
      status: 409,
      body: { code: "already_decided" },
    });
    expect(posts).toBe(1);
    expect(await balance(FLOAT)).toBe(float - amount.amount);
    expect(await balance("general_reserve:KES")).toBe(reserve - amount.amount);
    expect(await checkBalances(books.pool)).toEqual({ mismatches: [], unbalancedEntries: [] });
    expect((await audits()).map(({ action, actor }) => `${action} ${actor}`)).toEqual([
      "recon_case.opened recon-svc",
      "recon_case.taken mary",
      "recon_adjustment.proposed mary",
      "recon_adjustment.approved abel",
      "recon_case.adjusted abel",
    ]);
    // A proposal changes nothing that Insights counts; the approval resolves it.
    expect(
      (await told()).map(({ status, resolution }) => `${status} ${String(resolution)}`),
    ).toEqual(["open null", "taken null", "resolved adjusted"]);
  });

  it("stays with its owner when the ledger refuses, or the adjustment is rejected", async () => {
    // A reserve with nothing in it pays no loss.
    const found = await paidTwice();
    await call(maker, "POST", `/cases/${found.case_id}/take`, { version: 1 });
    const loss = {
      direction: "loss",
      amount: { amount_minor: "999999900", currency: "KES" },
      reason: "The rail paid it twice and will not give it back.",
      version: 2,
    };
    const proposed = asCase(
      (await call(maker, "POST", `/cases/${found.case_id}/adjustments`, loss)).body,
    );
    const decide = `/adjustments/${proposed.adjustments[0]?.adjustment_id ?? ""}/decisions`;
    const refused = await call(approver, "POST", decide, {
      decision: "approve",
      reason: "Looks right to me.",
    });
    expect(refused).toMatchObject({ status: 409, body: { code: "ledger_refused" } });
    const rejected = await call(approver, "POST", decide, {
      decision: "reject",
      reason: "Too much: one payment, not this.",
    });
    expect(rejected).toMatchObject({
      status: 200,
      body: { status: "taken", owner: "mary", adjustments: [{ status: "rejected" }] },
    });
    // A new one may be proposed now.
    const version = asCase(rejected.body).version;
    expect(
      await call(maker, "POST", `/cases/${found.case_id}/adjustments`, {
        ...loss,
        amount: { amount_minor: "300000", currency: "KES" },
        version,
      }),
    ).toMatchObject({ status: 201 });
  });
});

describe("an adjustment in a currency the reserve does not hold", () => {
  it("goes to the dollar reserve through fx_clearing, at the ledger's rate", async () => {
    const id = uuidV7();
    await pool.query(
      `INSERT INTO recon_cases (id, kind, rail, day, subject, amount, currency, detail, status,
                                owner, due_at, taken_at, version)
       VALUES ($1, 'missing_on_rail', 'mtn-ug', $2, $3, 1000000, 'UGX', 'Not on the statement.',
               'taken', 'mary', now(), now(), 2)`,
      [id, DAY, uuidV7()],
    );
    const gain = {
      direction: "gain",
      amount: { amount_minor: "1000000", currency: "UGX" },
      reason: "The rail never paid it; the float still holds it.",
      version: 2,
    };
    const proposed = asCase((await call(maker, "POST", `/cases/${id}/adjustments`, gain)).body);
    const decide = `/adjustments/${proposed.adjustments[0]?.adjustment_id ?? ""}/decisions`;
    const [float, reserve] = [
      await balance("rail_float:mtn-ug:UGX"),
      await balance("general_reserve:USD"),
    ];
    expect(
      await call(approver, "POST", decide, {
        decision: "approve",
        reason: "The rail says so too.",
      }),
    ).toMatchObject({ status: 200, body: { resolution: "adjusted" } });
    const rate = await ledger.latestRate("UGX", "USD");
    const lines = adjustmentLines("mtn-ug", "gain", money(1_000_000n, "UGX"), rate);
    const dollars = BigInt(lines[0]?.amount.amount_minor ?? "0");
    expect(dollars).toBeGreaterThan(0n);
    expect(await balance("rail_float:mtn-ug:UGX")).toBe(float + 1_000_000n);
    expect(await balance("general_reserve:USD")).toBe(reserve + dollars);
    expect(await checkBalances(books.pool)).toEqual({ mismatches: [], unbalancedEntries: [] });
  });
});
