// The proof behind the whole service: whatever is asked of it, in whatever
// order, the books balance, and the balances are the sum of their lines.
import { uuidV7 } from "@uplifta/contracts";
import { convert, inverseRate, money, multiply } from "@uplifta/money";
import fc from "fast-check";
import { afterAll, beforeAll, expect, inject, it } from "vitest";
import { getAccount } from "../src/accounts.ts";
import { LEDGER } from "../src/audit.ts";
import { checkBalances } from "../src/balance-check.ts";
import { openAccounts, payoutReserved, programmeAccounts, programmeFund } from "../src/chart.ts";
import { LedgerError } from "../src/errors.ts";
import { release, reserve, settle, settleMany } from "../src/funds.ts";
import { latestRate } from "../src/fx.ts";
import { post } from "../src/posting.ts";
import { credit, debit, posting, startLedger, type TestLedger } from "./helpers.ts";

let ledger: TestLedger;
beforeAll(async () => {
  ledger = await startLedger(inject("pgUrl"), 20);
});
afterAll(() => ledger.close());

const cents = fc.bigInt({ min: 1n, max: 2000n });
// Few ids, so repeats and reuse of one id for something else are common.
const id = fc.integer({ min: 0, max: 5 });
const command = fc.oneof(
  fc.record({ kind: fc.constant("give" as const), pence: cents, id }),
  fc.record({ kind: fc.constant("allocate" as const), pence: cents, id }),
  fc.record({ kind: fc.constant("float" as const), shillings: cents, id }),
  fc.record({ kind: fc.constant("reserve" as const), cents, id }),
  fc.record({ kind: fc.constant("release" as const), cents, id }),
  fc.record({
    kind: fc.constant("settle" as const),
    shillings: cents,
    id,
    off: fc.bigInt({ min: -2n, max: 2n }),
  }),
  fc.record({
    kind: fc.constant("settle many" as const),
    payments: fc.uniqueArray(fc.record({ shillings: cents, id }), {
      selector: (payment) => payment.id,
      minLength: 1,
      maxLength: 4,
    }),
  }),
);

type Command = typeof command extends fc.Arbitrary<infer T> ? T : never;
/** Has every outcome in it, which chance alone does not promise: see the end of the test. */
const everything: Command[] = [
  { kind: "give", pence: 2000n, id: 0 },
  { kind: "give", pence: 1999n, id: 0 },
  { kind: "allocate", pence: 2000n, id: 0 },
  { kind: "float", shillings: 2000n, id: 0 },
  { kind: "reserve", cents: 1000n, id: 0 },
  { kind: "reserve", cents: 2000n, id: 1 },
  { kind: "reserve", cents: 2000n, id: 2 },
  { kind: "release", cents: 100n, id: 0 },
  { kind: "settle", shillings: 100n, id: 1, off: 0n },
  { kind: "settle", shillings: 100n, id: 2, off: 2n },
  { kind: "settle many", payments: [{ shillings: 100n, id: 3 }] },
];

it("any sequence of operations, one by one or at once, keeps the books balanced", async () => {
  const { pool } = ledger;
  const toUsd = await latestRate(pool, "GBP", "USD");
  const toKes = await latestRate(pool, "USD", "KES");
  if (toUsd === undefined || toKes === undefined) throw new Error("no seeded rates");
  const done = new Map<string, number>();

  await fc.assert(
    fc.asyncProperty(
      fc.array(command, { minLength: 5, maxLength: 30 }),
      fc.boolean(),
      async (commands, parallel) => {
        const programmeId = uuidV7();
        await openAccounts(pool, programmeAccounts(programmeId), LEDGER);
        const ids = Array.from({ length: 6 }, () => uuidV7());

        const run = async (c: (typeof commands)[number]) => {
          if (c.kind === "settle many") {
            const payments = c.payments.map((payment) => {
              const paid = multiply(money(payment.shillings, "KES"), 100n);
              const reserved = convert(paid, inverseRate(toKes)).converted;
              return { attemptId: ids[payment.id] ?? "", reserved, paid };
            });
            const common = { programmeId, rail: "mpesa-ke", fxRateId: toKes.id };
            const all = await settleMany(pool, { ...common, payments }, LEDGER);
            return { created: all.some(({ created }) => created) };
          }
          const sourceId = ids[c.id] ?? "";
          const key = { sourceId, postingKind: c.kind };
          switch (c.kind) {
            case "give":
              return post(
                pool,
                {
                  ...posting([
                    debit("gateway_receivable:GBP", c.pence, "GBP"),
                    credit("unallocated_donations:GBP", c.pence, "GBP"),
                  ]),
                  ...key,
                },
                LEDGER,
              );
            case "allocate": {
              const value = convert(money(c.pence, "GBP"), toUsd).converted.amount;
              return post(
                pool,
                {
                  ...posting(
                    [
                      debit("unallocated_donations:GBP", c.pence, "GBP"),
                      credit("fx_clearing", c.pence, "GBP"),
                      debit("fx_clearing", value, "USD"),
                      credit(programmeFund(programmeId), value, "USD"),
                    ],
                    toUsd.id,
                  ),
                  ...key,
                },
                LEDGER,
              );
            }
            case "float": {
              const amount = multiply(money(c.shillings, "KES"), 100n).amount;
              return post(
                pool,
                {
                  ...posting([
                    debit("rail_float:mpesa-ke:KES", amount, "KES"),
                    credit("unallocated_donations:KES", amount, "KES"),
                  ]),
                  ...key,
                },
                LEDGER,
              );
            }
            case "reserve":
              return reserve(
                pool,
                {
                  reservationId: sourceId,
                  programmeId,
                  amount: money(c.cents, "USD"),
                },
                LEDGER,
              );
            case "release":
              return release(
                pool,
                {
                  attemptId: sourceId,
                  programmeId,
                  amount: money(c.cents, "USD"),
                },
                LEDGER,
              );
            case "settle": {
              const paid = multiply(money(c.shillings, "KES"), 100n);
              const value = convert(paid, inverseRate(toKes)).converted.amount + c.off;
              if (value <= 0n) return undefined;
              return settle(
                pool,
                {
                  attemptId: sourceId,
                  programmeId,
                  reserved: money(value, "USD"),
                  rail: "mpesa-ke",
                  paid,
                  fxRateId: toKes.id,
                },
                LEDGER,
              );
            }
          }
        };
        const attempt = async (c: (typeof commands)[number]) => {
          try {
            const result = await run(c);
            const name = `${c.kind} ${result?.created === true ? "booked" : "repeated"}`;
            done.set(name, (done.get(name) ?? 0) + 1);
          } catch (error) {
            // Refusals are expected. Anything else, a deadlock included, is not.
            if (!(error instanceof LedgerError)) throw error;
            done.set(error.code, (done.get(error.code) ?? 0) + 1);
          }
        };
        if (parallel) await Promise.all(commands.map(attempt));
        else for (const c of commands) await attempt(c);

        expect(await checkBalances(pool)).toEqual({ mismatches: [], unbalancedEntries: [] });
        for (const code of [programmeFund(programmeId), payoutReserved(programmeId)]) {
          const [balance] = (await getAccount(pool, code)).balances;
          expect(balance?.amount).toBeGreaterThanOrEqual(0n);
        }
      },
    ),
    { numRuns: 60, examples: [[everything, false]] },
  );

  // The test is worth something only if all of this really happened.
  for (const outcome of [
    "give booked",
    "allocate booked",
    "reserve booked",
    "release booked",
    "settle booked",
    "settle many booked",
    "insufficient_funds",
    "posting_conflict",
    "reserved_amount_mismatch",
  ]) {
    expect(done.get(outcome) ?? 0, `${outcome}: ${JSON.stringify([...done])}`).toBeGreaterThan(0);
  }
  // Ten seconds alone, but a minute when the whole suite runs. A deadlock would
  // not wait for this: Postgres reports it within a second.
}, 240_000);
