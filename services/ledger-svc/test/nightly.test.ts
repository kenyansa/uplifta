import { createLogger } from "@uplifta/logger";
import { Registry } from "prom-client";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { checkBalances } from "../src/balance-check.ts";
import type { FxRateProvider } from "../src/fx.ts";
import { createNightly, startDaily, untilHour } from "../src/nightly.ts";
import { post } from "../src/posting.ts";
import { credit, debit, posting, startLedger, type TestLedger } from "./helpers.ts";

let ledger: TestLedger;
beforeAll(async () => {
  ledger = await startLedger(inject("pgUrl"));
  await post(
    ledger.pool,
    posting([
      debit("gateway_receivable:GBP", 5000n, "GBP"),
      credit("unallocated_donations:GBP", 5000n, "GBP"),
    ]),
  );
});
afterAll(() => ledger.close());

const setCached = (balance: bigint) =>
  ledger.pool.query(
    `UPDATE account_balances SET balance = $1
     WHERE account_code = 'unallocated_donations:GBP' AND currency = 'GBP'`,
    [balance],
  );

async function runNightly(rates?: FxRateProvider) {
  const lines: string[] = [];
  const registry = new Registry();
  const logger = createLogger({
    service: "ledger-svc",
    level: "info",
    destination: { write: (line: string) => lines.push(line) },
  });
  await createNightly({ pool: ledger.pool, logger, registry, rates })();
  const logs = lines.map((line) => JSON.parse(line) as { level: string; msg: string });
  return { logs, metrics: await registry.metrics() };
}

describe("the nightly check", () => {
  it("finds nothing wrong with sound books", async () => {
    expect(await checkBalances(ledger.pool)).toEqual({ mismatches: [], unbalancedEntries: [] });
    const { logs, metrics } = await runNightly();
    expect(logs.map((l) => l.level)).toEqual(["info"]);
    expect(metrics).toContain('ledger_balance_check_problems{kind="balance_mismatch"} 0');
  });

  it("finds a corrupted cached balance, and raises an error and a metric", async () => {
    await setCached(5001n);
    try {
      expect(await checkBalances(ledger.pool)).toEqual({
        mismatches: [
          { account: "unallocated_donations:GBP", currency: "GBP", cached: "5001", actual: "5000" },
        ],
        unbalancedEntries: [],
      });
      const { logs, metrics } = await runNightly();
      expect(logs).toContainEqual(
        expect.objectContaining({ level: "error", msg: "the ledger's balances are wrong" }),
      );
      expect(metrics).toContain('ledger_balance_check_problems{kind="balance_mismatch"} 1');
    } finally {
      await setCached(5000n);
    }
  });

  it("finds a tampered line, and an entry that lost its lines, if the triggers were bypassed", async () => {
    const tamper = async (sql: string) => {
      const client = await ledger.owner.connect();
      try {
        await client.query("BEGIN");
        await client.query("ALTER TABLE journal_lines DISABLE TRIGGER append_only");
        await client.query(sql);
        return await checkBalances(client);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    };
    const changed = await tamper("UPDATE journal_lines SET amount = 1 WHERE side = 'debit'");
    expect(changed.unbalancedEntries).toHaveLength(1);
    expect(changed.mismatches).toHaveLength(1);
    const emptied = await tamper("DELETE FROM journal_lines");
    expect(emptied.unbalancedEntries).toHaveLength(1);
    expect(emptied.mismatches).toHaveLength(2);
  });

  it("still checks the books, and keeps the old rates, when the rate provider is down", async () => {
    const down: FxRateProvider = {
      name: "down",
      fetchQuotes: () => Promise.reject(new Error("no answer")),
    };
    const { logs, metrics } = await runNightly(down);
    expect(logs).toContainEqual(
      expect.objectContaining({ level: "error", job: "fx rates", msg: "nightly job failed" }),
    );
    expect(metrics).toContain('ledger_balance_check_problems{kind="balance_mismatch"} 0');
  });
});

describe("the daily schedule", () => {
  it("counts to the next time it is that hour in UTC", () => {
    const hours = (time: string) => untilHour(1, new Date(time)) / 3_600_000;
    expect(hours("2026-12-15T00:00:00Z")).toBe(1);
    expect(hours("2026-12-15T01:00:00Z")).toBe(24);
    expect(hours("2026-12-31T23:30:00Z")).toBe(1.5);
  });

  it("runs at once and then every day, until stopped", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-15T13:00:00Z") });
    try {
      const task = vi.fn(() => Promise.resolve());
      const daily = startDaily(1, task);
      expect(task).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(12 * 3_600_000);
      expect(task).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(24 * 3_600_000);
      expect(task).toHaveBeenCalledTimes(3);
      await daily.stop();
      await vi.advanceTimersByTimeAsync(48 * 3_600_000);
      expect(task).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
