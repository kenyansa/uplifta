# ledger-svc

The double-entry ledger: the only record of where the money is (spec §7). Runs on port 4002, with its own database (ADR-0001).

Migrations run as `ledger_svc_owner`; the service connects as `ledger_svc`, which can add entries but never change them (see "Databases" in [`infra/README.md`](../../infra/README.md)).

```sh
npm run dev -w @uplifta/ledger-svc   # needs `npm run infra:up`
npm test -- --project ledger-svc     # needs Docker
```

| Path       | Answers                                                         |
| ---------- | --------------------------------------------------------------- |
| `/health`  | the process is up (dependencies not checked)                    |
| `/ready`   | its dependencies are usable; 503 and the failing check when not |
| `/metrics` | Prometheus metrics                                              |

- `src/app.ts`: routes. Each declares Zod schemas for its input and responses.
- `src/server.ts`: opens resources (database, relay, consumers) and closes them on shutdown.
- `src/main.ts`: starts telemetry before anything else is loaded; rarely changes.
- `migrations/`: `<timestamp>_<name>.sql`, applied on start.

## What the database enforces

These hold whatever the service does; `test/schema.test.ts` proves each one at SQL level.

- An entry has at least two lines, and debits equal credits in each currency. Checked when the transaction commits.
- An entry that spans currencies names its FX rate.
- Lines are added only by the transaction that posted the entry. Accounts, rates, entries and lines are never updated, deleted or truncated; corrections are reversing entries.
- A posting is booked once per `(source_type, source_id, posting_kind)`.
- An account is used only in currencies it has been opened in: opening one means a row in `accounts` and one in `account_balances` per currency.
- A balance goes below zero only on accounts marked `may_overdraw`.

`account_balances` is a cache that the service must update in the same transaction as the lines; the database does not do it. The check on an entry runs once per line, so an entry of 1,000 lines takes about a second to commit; a usual one takes a few milliseconds.
