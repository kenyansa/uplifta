import { createLogger } from "@uplifta/logger";
import { Registry } from "prom-client";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { LEDGER } from "../src/audit.ts";
import { checkBalances, checkGifts } from "../src/balance-check.ts";
import type { FxRateProvider } from "../src/fx.ts";
import { createNightly } from "../src/nightly.ts";
import { post } from "../src/posting.ts";
import { credit, debit, posting, startLedger, type TestLedger } from "./helpers.ts";

let ledger: TestLedger;
beforeAll(async () => {
  ledger = await startLedger(inject("pgUrl"));
  await post(
    ledger.pool,
    posting([debit("gateway_receivable:GBP", 5000n, "GBP"), credit("fx_gain_loss", 5000n, "GBP")]),
    LEDGER,
  );
});
afterAll(() => ledger.close());

const setCached = (balance: bigint) =>
  ledger.pool.query(
    `UPDATE account_balances SET balance = $1
     WHERE account_code = 'fx_gain_loss' AND currency = 'GBP'`,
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
        mismatches: [{ account: "fx_gain_loss", currency: "GBP", cached: "5001", actual: "5000" }],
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

  it("finds gift money that belongs to no gift", async () => {
    const stray = (from: string, to: string) =>
      post(ledger.pool, posting([debit(from, 70n, "GBP"), credit(to, 70n, "GBP")]), LEDGER);
    await stray("gateway_receivable:GBP", "unallocated_donations:GBP");
    try {
      expect(await checkGifts(ledger.pool)).toEqual([
        { what: "unallocated_donations:GBP", cached: "0", actual: "70" },
      ]);
      const { logs, metrics } = await runNightly();
      expect(logs).toContainEqual(expect.objectContaining({ level: "error" }));
      expect(metrics).toContain('ledger_balance_check_problems{kind="gift_mismatch"} 1');
    } finally {
      await stray("unallocated_donations:GBP", "gateway_receivable:GBP");
    }
  });
});
