// The 3-way match (§8.5): a clean day matches 100%, and each kind of
// mismatch, seeded, opens its case.
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import type { StatementLine } from "@uplifta/rails";
import { createTestDatabase } from "@uplifta/test-utils";
import { Registry } from "prom-client";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { matchDay } from "../src/match.ts";
import { registerReconMetrics } from "../src/metrics.ts";
import { endedDays, reconcile } from "../src/nightly.ts";
import { migrationSets } from "../src/server.ts";
import { ingest } from "../src/statements.ts";
import { addWorkingDays } from "../src/working-days.ts";
import { KES, MPESA, book, lineOf, pay, railsWriting } from "./sides.ts";

let pool: Pool;
beforeAll(async () => {
  const url = await createTestDatabase(inject("pgUrl"), "recon_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "recon-match-test" });
});
afterAll(() => pool.end());
beforeEach(async () => {
  await pool.query(
    `TRUNCATE recon_adjustments, recon_cases, day_matches, rail_statement_lines, statements,
              ledger_closings, payment_attempts, payments, outbox`,
  );
});

const DAY = "2027-01-15";
// 10:00 in Nairobi.
const MORNING = new Date("2027-01-15T07:00:00Z");
const later = (minutes: number) => new Date(MORNING.getTime() + minutes * 60_000);

async function run(lines: StatementLine[], day = DAY) {
  const { statements } = railsWriting(new Map([[`mpesa-ke ${day}`, lines]]));
  await ingest(pool, statements, "mpesa-ke", day);
  return matchDay(pool, "mpesa-ke", day, MPESA.statementDay(day));
}
const cases = async () =>
  (
    await pool.query<{ kind: string; subject: string; amount: bigint; expected: bigint | null }>(
      "SELECT kind, subject, amount, expected FROM recon_cases ORDER BY kind, subject",
    )
  ).rows;

describe("a day", () => {
  it("that is clean matches 100%, and opens nothing", async () => {
    const paid = [
      await pay(pool, later(0)),
      await pay(pool, later(30)),
      await pay(pool, later(60)),
    ];
    // Some other day's payment is not this day's business.
    await pay(pool, new Date("2027-01-16T07:00:00Z"));
    expect(await run(paid.map((one) => lineOf(one)))).toEqual({
      rail: "mpesa-ke",
      day: DAY,
      items: 3,
      matched: 3,
      exceptions: 0,
      opened: 0,
    });
    expect(await cases()).toEqual([]);
  });

  it("finds each kind of mismatch, and opens one case for each", async () => {
    const clean = await pay(pool, later(0));
    const notOnRail = await pay(pool, later(10));
    const unbooked = await pay(pool, later(20), { ledger: "nothing" });
    const tooMuch = await pay(pool, later(30));
    const bookedWrong = await pay(pool, later(40), { ledger: KES(2999n) });
    const twice = await pay(pool, later(50));
    const failed = await pay(pool, later(60), { status: "failed" });
    const released = await pay(pool, later(70), { ledger: "released" });
    const stranger = { ...clean, reference: "00000000-0000-4000-8000-000000000001" };

    const result = await run([
      lineOf(clean),
      lineOf(unbooked),
      lineOf(tooMuch, { amount: KES(3100n) }),
      lineOf(bookedWrong),
      lineOf(twice),
      lineOf(twice, { railId: "RAGAIN0001" }),
      lineOf(failed, { railId: "RFAILED001" }),
      lineOf(released),
      lineOf(stranger, { railId: "RSTRANGER1" }),
    ]);
    expect(await cases()).toEqual(
      [
        {
          kind: "amount_mismatch",
          subject: bookedWrong.reference,
          amount: 300_000n,
          expected: 299_900n,
        },
        {
          kind: "amount_mismatch",
          subject: tooMuch.reference,
          amount: 310_000n,
          expected: 300_000n,
        },
        { kind: "duplicate_on_rail", subject: twice.reference, amount: 300_000n, expected: null },
        {
          kind: "missing_in_ledger",
          subject: unbooked.reference,
          amount: 300_000n,
          expected: null,
        },
        { kind: "missing_in_ledger", subject: "rail:RSTRANGER1", amount: 300_000n, expected: null },
        { kind: "missing_on_rail", subject: notOnRail.reference, amount: 300_000n, expected: null },
        { kind: "status_mismatch", subject: failed.reference, amount: 300_000n, expected: null },
        { kind: "status_mismatch", subject: released.reference, amount: 300_000n, expected: null },
      ].sort((a, b) => (a.kind + a.subject < b.kind + b.subject ? -1 : 1)),
    );
    // Nine lines and one payment that is on none; only the first agrees.
    expect(result).toMatchObject({ items: 10, matched: 1, exceptions: 8, opened: 8 });

    // Due in one working day where money may be lost, three for the others.
    const due = await pool.query<{ kind: string; days: number }>(
      `SELECT kind, round(extract(epoch FROM due_at - opened_at) / 86400)::int AS days
         FROM recon_cases GROUP BY kind, days ORDER BY kind`,
    );
    for (const { kind, days } of due.rows) {
      const working = ["duplicate_on_rail", "amount_mismatch"].includes(kind) ? 1 : 3;
      const opened = new Date();
      const expected = Math.round(
        (addWorkingDays(opened, working).getTime() - opened.getTime()) / 86_400_000,
      );
      expect([kind, days]).toEqual([kind, expected]);
    }

    // Matched again, the same exceptions are the same cases.
    expect(await matchDay(pool, "mpesa-ke", DAY, MPESA.statementDay(DAY))).toMatchObject({
      exceptions: 8,
      opened: 0,
    });
    const audited = await pool.query(
      "SELECT count(*)::int AS n FROM outbox WHERE topic = 'audit.events'",
    );
    expect(audited.rows).toEqual([{ n: 8 }]);

    // Insights hears of each case once, and of each run (D45): the later replaces the earlier.
    const told = await pool.query<{ type: string; payload: Record<string, unknown> }>(
      `SELECT event_type AS type, payload->'payload' AS payload FROM outbox
        WHERE topic = 'recon.exceptions' ORDER BY seq`,
    );
    const types = told.rows.map(({ type }) => type);
    expect(types.filter((type) => type === "recon.case_changed")).toHaveLength(8);
    const runs = told.rows.filter(({ type }) => type === "recon.run_completed");
    expect(runs.map(({ payload }) => payload)).toMatchObject([
      { rail: "mpesa-ke", day: DAY, items: 10, matched: 1, exceptions: 8 },
      { rail: "mpesa-ke", day: DAY, items: 10, matched: 1, exceptions: 8 },
    ]);
    expect(told.rows.at(0)?.payload).toMatchObject({
      kind: expect.any(String) as string,
      amount: { amount_minor: "300000", currency: "KES" },
      status: "open",
      resolution: null,
    });
    expect(Object.keys(told.rows.at(0)?.payload ?? {})).not.toContain("subject");
  });

  it("finds a payment paid twice, on two days, by two attempts", async () => {
    const first = await pay(pool, later(0), { status: "failed" });
    // Its second attempt, on the next day.
    const retried = await pay(pool, new Date("2027-01-16T07:00:00Z"));
    await pool.query(
      "UPDATE payment_attempts SET transfer_id = $1, number = 2 WHERE attempt_id = $2",
      [first.transferId, retried.attemptId],
    );
    await run([lineOf(first, { railId: "RFIRST0001" })]);
    await run([lineOf(retried)], "2027-01-16");
    const twice = (await cases()).filter(({ kind }) => kind === "duplicate_on_rail");
    expect(twice).toEqual([
      {
        kind: "duplicate_on_rail",
        subject: `transfer:${first.transferId}`,
        amount: 300_000n,
        expected: null,
      },
    ]);
  });

  it("leaves a payment of the day's last hour to the next day's statement", async () => {
    // 23:30 in Nairobi, on the next day's statement.
    const late = await pay(pool, new Date("2027-01-15T20:30:00Z"));
    expect(await run([])).toMatchObject({ items: 0, matched: 0, exceptions: 0 });
    expect(await run([lineOf(late)], "2027-01-16")).toMatchObject({ items: 1, matched: 1 });
    expect(await cases()).toEqual([]);
  });

  it("is matched once its statement is in, and its statement is read once", async () => {
    expect(await matchDay(pool, "mpesa-ke", DAY, MPESA.statementDay(DAY))).toBeUndefined();
    const paid = await pay(pool, later(0), { ledger: "nothing" });
    const days = new Map([[`mpesa-ke ${DAY}`, [lineOf(paid)]]]);
    const { statements, asked } = railsWriting(days, ["mpesa-ke"]);
    expect(await ingest(pool, statements, "mpesa-ke", DAY)).toBe(true);
    days.set(`mpesa-ke ${DAY}`, []);
    expect(await ingest(pool, statements, "mpesa-ke", DAY)).toBe(false);
    expect(asked).toEqual([`payout-svc mpesa-ke ${DAY}`]);
    await matchDay(pool, "mpesa-ke", DAY, MPESA.statementDay(DAY));
    // The ledger's news came late: the case stays for a person.
    await book(pool, paid.attemptId, paid.amount, later(5));
    await matchDay(pool, "mpesa-ke", DAY, MPESA.statementDay(DAY));
    expect((await cases()).map(({ kind }) => kind)).toEqual(["missing_in_ledger"]);
  });
});

describe("what Prometheus is told", () => {
  it("the latest day's match of each rail, and the cases still open and overdue", async () => {
    const registry = new Registry();
    registerReconMetrics(registry, pool);
    const clean = await pay(pool, later(0));
    await pay(pool, later(10));
    await run([lineOf(clean)]);
    await pool.query("UPDATE recon_cases SET due_at = now() - interval '1 hour'");
    const read = async (name: string, labels: Record<string, string>) => {
      const metric = (await registry.getMetricsAsJSON()).find((one) => one.name === name);
      return metric?.values.find((value) =>
        Object.entries(labels).every(([key, wanted]) => value.labels[key] === wanted),
      )?.value;
    };
    expect(await read("recon_last_day_items", { rail: "mpesa-ke" })).toBe(2);
    expect(await read("recon_last_day_matched", { rail: "mpesa-ke" })).toBe(1);
    expect(await read("recon_cases_unresolved", { kind: "missing_on_rail", status: "open" })).toBe(
      1,
    );
    expect(await read("recon_cases_unresolved", { kind: "amount_mismatch", status: "open" })).toBe(
      0,
    );
    expect(await read("recon_cases_overdue", { kind: "missing_on_rail" })).toBe(1);
  });
});

describe("each night", () => {
  it("reads and matches the days just ended, of every rail", async () => {
    const paid = await pay(pool, later(0));
    const { statements, asked } = railsWriting(new Map([[`mpesa-ke ${DAY}`, [lineOf(paid)]]]));
    // 05:00 in Nairobi, the next day.
    const night = new Date("2027-01-16T02:00:00Z");
    expect(endedDays(statements, "mpesa-ke", night)).toEqual(["2027-01-13", "2027-01-14", DAY]);
    const logger = createLogger({ service: "recon-svc", level: "silent" });
    await reconcile(pool, statements, logger, night);
    await reconcile(pool, statements, logger, night);
    expect(asked.filter((one) => one.includes("mpesa-ke"))).toEqual([
      "rail-simulator mpesa-ke 2027-01-13",
      "rail-simulator mpesa-ke 2027-01-14",
      `rail-simulator mpesa-ke ${DAY}`,
    ]);
    const { rows } = await pool.query(
      "SELECT items, matched FROM day_matches WHERE rail = 'mpesa-ke' AND day = $1",
      [DAY],
    );
    expect(rows).toEqual([{ items: 1, matched: 1 }]);
  });
});

describe("working days", () => {
  it.each([
    ["2027-01-15T10:00:00Z", 1, "2027-01-18T10:00:00Z"], // Friday → Monday
    ["2027-01-16T10:00:00Z", 1, "2027-01-18T10:00:00Z"], // Saturday → Monday
    ["2027-01-13T10:00:00Z", 3, "2027-01-18T10:00:00Z"], // Wednesday → Monday
    ["2027-01-11T10:00:00Z", 3, "2027-01-14T10:00:00Z"], // Monday → Thursday
  ])("from %s, %i later is %s", (from, days, due) => {
    expect(addWorkingDays(new Date(from), days)).toEqual(new Date(due));
  });
});
