// The ledger's rules, proven at SQL level (PLAN 1.1). Unless a test says
// otherwise it runs as `ledger_svc`, with the privileges the service has.
import { randomUUID } from "node:crypto";
import { uuidV7 } from "@uplifta/contracts";
import { createPool, migrate, withTransaction, type Pool, type PoolClient } from "@uplifta/db";
import { CURRENCY_CODES } from "@uplifta/money";
import { createOwnedTestDatabase } from "@uplifta/test-utils";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { migrationSets } from "../src/server.ts";

let service: Pool;
let owner: Pool;

const FUND = "programme_fund:malawi";
const BANK = "bank_cash:GBP";
const DONATIONS = "unallocated_donations:GBP";
const FX = "fx_clearing";

beforeAll(async () => {
  const { url, ownerUrl } = await createOwnedTestDatabase(inject("pgUrl"), "ledger_svc");
  await migrate({ url: ownerUrl, sets: migrationSets });
  service = createPool({ url, applicationName: "ledger-schema-test" });
  owner = createPool({ url: ownerUrl, applicationName: "ledger-schema-test-owner" });

  await openAccount(BANK, "asset", ["GBP"]);
  await openAccount(DONATIONS, "liability", ["GBP"]);
  await openAccount(FUND, "liability", ["USD"]);
  await openAccount(FX, "equity", ["GBP", "USD", "JPY"], true);
  await service.query(
    `INSERT INTO fx_rates (id, from_currency, to_currency, numerator, denominator, source, as_of)
     VALUES ('rate-1', 'GBP', 'USD', 127, 100, 'test', now())`,
  );
});
afterAll(async () => {
  await service.end();
  await owner.end();
});

async function openAccount(code: string, type: string, currencies: string[], mayOverdraw = false) {
  await service.query("INSERT INTO accounts (code, type, may_overdraw) VALUES ($1, $2, $3)", [
    code,
    type,
    mayOverdraw,
  ]);
  for (const currency of currencies) {
    await service.query(
      "INSERT INTO account_balances (account_code, currency, may_overdraw) VALUES ($1, $2, $3)",
      [code, currency, mayOverdraw],
    );
  }
}

type Line = [account: string, side: "debit" | "credit", amount: bigint, currency: string];

const gift: Line[] = [
  [BANK, "debit", 5000n, "GBP"],
  [DONATIONS, "credit", 5000n, "GBP"],
];

async function insertLines(client: PoolClient, entryId: string, lines: Line[], from = 1) {
  for (const [index, [account, side, amount, currency]] of lines.entries()) {
    await client.query(
      `INSERT INTO journal_lines (entry_id, line_no, account_code, currency, side, amount)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [entryId, from + index, account, currency, side, amount],
    );
  }
}

interface Posting {
  sourceId?: string;
  kind?: string;
  rate?: string | null;
}

async function insertEntry(client: PoolClient, posting: Posting = {}): Promise<string> {
  const id = uuidV7();
  await client.query(
    `INSERT INTO journal_entries (id, source_type, source_id, posting_kind, fx_rate_id)
     VALUES ($1, 'donation', $2, $3, $4)`,
    [id, posting.sourceId ?? randomUUID(), posting.kind ?? "received", posting.rate ?? null],
  );
  return id;
}

const post = (lines: Line[], posting: Posting = {}) =>
  withTransaction(service, async (client) => {
    const id = await insertEntry(client, posting);
    await insertLines(client, id, lines);
    return id;
  });

async function entryExists(id: string): Promise<boolean> {
  const { rowCount } = await service.query("SELECT FROM journal_entries WHERE id = $1", [id]);
  return rowCount === 1;
}

const DENIED = { code: "42501" };
const APPEND_ONLY = { code: "23001" };
const UNBALANCED = { code: "23514", constraint: "journal_entry_balanced" };

describe("a journal entry balances per currency (LED-1)", () => {
  it("commits when debits equal credits", async () => {
    expect(await entryExists(await post(gift))).toBe(true);
  });

  it("is checked at commit, so nothing of an unbalanced entry is kept", async () => {
    let id = "";
    let reachedCommit = false;
    const attempt = withTransaction(service, async (client) => {
      id = await insertEntry(client);
      await insertLines(client, id, [
        [BANK, "debit", 5000n, "GBP"],
        [DONATIONS, "credit", 4999n, "GBP"],
      ]);
      reachedCommit = true;
    });
    await expect(attempt).rejects.toMatchObject(UNBALANCED);
    expect(reachedCommit).toBe(true);
    expect(await entryExists(id)).toBe(false);
  });

  it("refuses equal amounts in different currencies", async () => {
    await expect(
      post(
        [
          [BANK, "debit", 5000n, "GBP"],
          [FUND, "credit", 5000n, "USD"],
        ],
        { rate: "rate-1" },
      ),
    ).rejects.toMatchObject(UNBALANCED);
  });

  it("refuses an entry with no lines, or only one", async () => {
    const tooFew = { code: "23514", constraint: "journal_entry_min_lines" };
    await expect(post([])).rejects.toMatchObject(tooFew);
    await expect(post([[BANK, "debit", 1n, "GBP"]])).rejects.toMatchObject(tooFew);
  });

  it("accepts a conversion through fx_clearing, but only with its rate (LED-4)", async () => {
    const conversion: Line[] = [
      [DONATIONS, "debit", 5000n, "GBP"],
      [FX, "credit", 5000n, "GBP"],
      [FX, "debit", 6350n, "USD"],
      [FUND, "credit", 6350n, "USD"],
    ];
    expect(await entryExists(await post(conversion, { rate: "rate-1" }))).toBe(true);
    await expect(post(conversion)).rejects.toMatchObject({
      code: "23514",
      constraint: "journal_entry_fx_rate",
    });
    await expect(post(conversion, { rate: "no-such-rate" })).rejects.toMatchObject({
      code: "23503",
    });
  });

  it("does not overflow when the lines add up to more than a BIGINT", async () => {
    const max = 2n ** 63n - 1n;
    const huge: Line[] = [
      [BANK, "debit", max, "GBP"],
      [BANK, "debit", max, "GBP"],
      [DONATIONS, "credit", max, "GBP"],
    ];
    await expect(post(huge)).rejects.toMatchObject(UNBALANCED);
    await post([...huge, [DONATIONS, "credit", max, "GBP"]]);
  });

  it("commits any random entry exactly when every currency nets to zero", async () => {
    const line = fc.tuple(
      fc.constant(FX),
      fc.constantFrom("debit" as const, "credit" as const),
      fc.bigInt({ min: 1n, max: 3n }),
      fc.constantFrom("GBP", "USD", "JPY"),
    );
    const outcomes = { committed: 0, refused: 0 };
    // Half are completed into balanced entries; the rest rarely balance.
    await fc.assert(
      fc.asyncProperty(
        fc.array(line, { minLength: 2, maxLength: 6 }),
        fc.boolean(),
        async (random, complete) => {
          const lines: Line[] = complete
            ? random.flatMap(([account, side, amount, currency]): Line[] => [
                [account, side, amount, currency],
                [account, side === "debit" ? "credit" : "debit", amount, currency],
              ])
            : random;
          const net = new Map<string, bigint>();
          for (const [, side, amount, currency] of lines) {
            net.set(currency, (net.get(currency) ?? 0n) + (side === "debit" ? amount : -amount));
          }
          const balanced = [...net.values()].every((n) => n === 0n);
          if (balanced) {
            await post(lines, { rate: "rate-1" });
            outcomes.committed++;
          } else {
            await expect(post(lines, { rate: "rate-1" })).rejects.toMatchObject(UNBALANCED);
            outcomes.refused++;
          }
        },
      ),
      { numRuns: 150 },
    );
    expect(outcomes.committed).toBeGreaterThan(20);
    expect(outcomes.refused).toBeGreaterThan(20);
  });
});

describe("a posted entry never changes", () => {
  it("takes no more lines, not even balanced ones", async () => {
    const id = await post(gift);
    await expect(
      withTransaction(service, (client) => insertLines(client, id, gift, 3)),
    ).rejects.toMatchObject({ code: "23514", constraint: "journal_entry_closed" });
  });

  it("still checks lines added after the constraints were checked early", async () => {
    await expect(
      withTransaction(service, async (client) => {
        const id = await insertEntry(client);
        await insertLines(client, id, gift);
        await client.query("SET CONSTRAINTS ALL IMMEDIATE");
        await client.query("SET CONSTRAINTS ALL DEFERRED");
        await insertLines(client, id, [[BANK, "debit", 1n, "GBP"]], 3);
      }),
    ).rejects.toMatchObject(UNBALANCED);
  });

  const changes = [
    "UPDATE journal_entries SET source_id = 'x'",
    "DELETE FROM journal_entries",
    "UPDATE journal_lines SET amount = amount + 1",
    "DELETE FROM journal_lines",
    "UPDATE fx_rates SET numerator = 1",
    "DELETE FROM fx_rates",
    "UPDATE accounts SET type = 'asset'",
    "DELETE FROM accounts",
    // CASCADE reaches the tables that refer to it, so this one is tried alone.
    "TRUNCATE journal_lines",
    "TRUNCATE journal_entries CASCADE",
    "TRUNCATE fx_rates CASCADE",
    "TRUNCATE accounts CASCADE",
  ];

  it.each(changes)("the service may not: %s", async (sql) => {
    await post(gift);
    await expect(service.query(sql)).rejects.toMatchObject(DENIED);
  });

  it.each(changes)("a trigger stops even the owner: %s", async (sql) => {
    await post(gift);
    await expect(owner.query(sql)).rejects.toMatchObject(APPEND_ONLY);
  });
});

describe("a posting is booked once (§5.2)", () => {
  it("refuses a second entry with the same source and kind", async () => {
    const sourceId = randomUUID();
    await post(gift, { sourceId, kind: "received" });
    await expect(post(gift, { sourceId, kind: "received" })).rejects.toMatchObject({
      code: "23505",
      constraint: "journal_entries_posting_key",
    });
    await post(gift, { sourceId, kind: "fee" });
  });

  it("books one of two at the same moment", async () => {
    const sourceId = randomUUID();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => post(gift, { sourceId })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
});

describe("lines", () => {
  it.each([0n, -1n])("refuse an amount of %s", async (amount) => {
    await expect(
      post([
        [BANK, "debit", amount, "GBP"],
        [DONATIONS, "credit", amount, "GBP"],
      ]),
    ).rejects.toMatchObject({ code: "23514", constraint: "journal_lines_amount_check" });
  });

  it("refuse an account that is unknown, or not open in that currency", async () => {
    for (const [account, currency] of [
      ["no_such_account", "GBP"],
      [BANK, "USD"],
    ] as const) {
      await expect(
        post([
          [account, "debit", 1n, currency],
          [FX, "credit", 1n, currency],
        ]),
      ).rejects.toMatchObject({ code: "23503", constraint: "journal_lines_account_open" });
    }
  });
});

describe("currencies", () => {
  it("are exactly those in packages/money", async () => {
    const accepts = async (code: string) =>
      owner.query("SELECT $1::text::currency_code", [code]).then(
        () => true,
        () => false,
      );
    for (const code of CURRENCY_CODES) expect(await accepts(code), code).toBe(true);
    for (const code of ["XXX", "gbp", "", "NGN"]) expect(await accepts(code), code).toBe(false);
    const { rows } = await owner.query<{ listed: number }>(
      `SELECT (SELECT count(*)::int FROM regexp_matches(pg_get_constraintdef(oid), '''[A-Z]{3}''', 'g')) AS listed
         FROM pg_constraint WHERE conname = 'currency_code_check'`,
    );
    expect(rows).toEqual([{ listed: CURRENCY_CODES.length }]);
  });
});

describe("account balances", () => {
  const setBalance = (account: string, amount: bigint) =>
    withTransaction(service, async (client) => {
      const { rows } = await client.query<{ balance: bigint }>(
        "SELECT balance FROM account_balances WHERE account_code = $1 AND currency = 'GBP' FOR UPDATE",
        [account],
      );
      expect(rows).toHaveLength(1);
      await client.query(
        "UPDATE account_balances SET balance = $2, updated_at = now() WHERE account_code = $1 AND currency = 'GBP'",
        [account, amount],
      );
    });

  it("cannot go below zero unless the account may overdraw (LED-6)", async () => {
    await setBalance(BANK, 0n);
    await expect(setBalance(BANK, -1n)).rejects.toMatchObject({
      code: "23514",
      constraint: "account_balances_not_overdrawn",
    });
    await setBalance(FX, -1n);
  });

  it("take the overdraft rule from the account, and the service cannot change it", async () => {
    await service.query("INSERT INTO accounts (code, type) VALUES ('bank_cash:EUR', 'asset')");
    await expect(
      service.query(
        "INSERT INTO account_balances (account_code, currency, may_overdraw) VALUES ('bank_cash:EUR', 'EUR', true)",
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      service.query("UPDATE account_balances SET may_overdraw = true"),
    ).rejects.toMatchObject(DENIED);
    await expect(service.query("DELETE FROM account_balances")).rejects.toMatchObject(DENIED);
  });

  it("start at zero", async () => {
    await expect(
      service.query(
        "INSERT INTO account_balances (account_code, currency, may_overdraw, balance) VALUES ($1, 'CHF', true, 5)",
        [FX],
      ),
    ).rejects.toMatchObject(DENIED);
  });
});

describe("fx rates", () => {
  const insertRate = (from: string, to: string, numerator: bigint, denominator: bigint) =>
    service.query(
      `INSERT INTO fx_rates (id, from_currency, to_currency, numerator, denominator, source, as_of)
       VALUES ($1, $2, $3, $4, $5, 'test', now())`,
      [randomUUID(), from, to, numerator, denominator],
    );

  it("are positive ratios between two different currencies", async () => {
    await insertRate("USD", "MWK", 173_450n, 100n);
    await expect(insertRate("USD", "USD", 1n, 1n)).rejects.toMatchObject({ code: "23514" });
    await expect(insertRate("USD", "KES", 0n, 1n)).rejects.toMatchObject({ code: "23514" });
    await expect(insertRate("USD", "KES", 1n, 0n)).rejects.toMatchObject({ code: "23514" });
  });
});

describe("the service's role", () => {
  it("has these privileges and no others", async () => {
    const { rows } = await owner.query<{ grant: string }>(
      `SELECT table_name || ' ' || privilege_type AS grant
         FROM information_schema.table_privileges WHERE grantee = 'ledger_svc'
       UNION ALL
       SELECT c.table_name || ' ' || c.privilege_type || ' (' ||
              string_agg(c.column_name, ', ' ORDER BY col.ordinal_position) || ')'
         FROM information_schema.column_privileges c
         JOIN information_schema.columns col USING (table_schema, table_name, column_name)
        WHERE c.grantee = 'ledger_svc' AND NOT EXISTS (
              SELECT FROM information_schema.table_privileges t
               WHERE t.grantee = c.grantee AND t.table_name = c.table_name
                 AND t.privilege_type = c.privilege_type)
        GROUP BY c.table_name, c.privilege_type`,
    );
    expect(rows.map((row) => row.grant).sort()).toEqual([
      "account_balances INSERT (account_code, currency, may_overdraw)",
      "account_balances SELECT",
      "account_balances UPDATE (balance, updated_at)",
      "accounts INSERT (code, type, may_overdraw)",
      "accounts SELECT",
      "allocation_reversals INSERT (allocation_id, donation_id, refund_id, entry_id)",
      "allocation_reversals SELECT",
      "allocations INSERT (id, programme_id, currency, amount, fund_amount, fx_rate_id, reason)",
      "allocations SELECT",
      "fx_rates INSERT (id, from_currency, to_currency, numerator, denominator, source, as_of)",
      "fx_rates SELECT",
      "gift_movements INSERT",
      "gift_movements SELECT",
      "gifts INSERT (donation_id, currency, amount, country, programme_id)",
      "gifts SELECT",
      "gifts UPDATE (available, allocated)",
      "inbox INSERT",
      "inbox SELECT",
      "journal_entries INSERT (id, source_type, source_id, posting_kind, fx_rate_id)",
      "journal_entries SELECT",
      "journal_lines INSERT",
      "journal_lines SELECT",
      "outbox DELETE",
      "outbox INSERT",
      "outbox SELECT",
      "outbox UPDATE",
      "programmes INSERT (id, country)",
      "programmes SELECT",
      "refund_holds INSERT (id, donation_id, from_gift, from_reserve, coverage_source)",
      "refund_holds SELECT",
    ]);
  });

  it("cannot grant itself more", async () => {
    // Postgres only warns that nothing was granted, so look at the effect.
    await service.query("GRANT UPDATE ON journal_lines TO ledger_svc");
    await expect(service.query("UPDATE journal_lines SET amount = 1")).rejects.toMatchObject(
      DENIED,
    );
  });

  it.each([
    "ALTER TABLE journal_lines DISABLE TRIGGER ALL",
    "SET session_replication_role = replica",
    "SET ROLE ledger_svc_owner",
    "CREATE TABLE extra (id int)",
    // A temporary table could otherwise stand in for the real one in the checks.
    "CREATE TEMP TABLE journal_lines (id int)",
    "DROP TABLE journal_lines",
    "INSERT INTO journal_entries (id, source_type, source_id, posting_kind, posted_at) VALUES (gen_random_uuid(), 'a', 'b', 'c', '2020-01-01')",
  ])("may not: %s", async (sql) => {
    await expect(service.query(sql)).rejects.toMatchObject(DENIED);
  });
});
