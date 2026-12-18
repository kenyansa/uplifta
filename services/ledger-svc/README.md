# ledger-svc

The double-entry ledger: the only record of where the money is (spec §7). Runs on port 4002, with its own database (ADR-0001).

Migrations run as `ledger_svc_owner`; the service connects as `ledger_svc`, which can add entries but never change them (see "Databases" in [`infra/README.md`](../../infra/README.md)).

```sh
npm run dev -w @uplifta/ledger-svc   # needs `npm run infra:up`
npm test -- --project ledger-svc     # needs Docker
```

| Path                             | Answers                                                          |
| -------------------------------- | ---------------------------------------------------------------- |
| `/health`                        | the process is up (dependencies not checked)                     |
| `/ready`                         | its dependencies are usable; 503 and the failing check when not  |
| `/metrics`                       | Prometheus metrics                                               |
| `POST /postings`                 | books any balanced entry                                         |
| `POST /funds/reserve`            | programme fund → reserved, for a batch or a retried transfer     |
| `POST /funds/settle`             | reserved → rail float, for a confirmed transfer                  |
| `POST /funds/settle-many`        | the same for up to 200 of one programme and rail, all or none    |
| `POST /funds/release`            | reserved → programme fund, for a transfer that definitely failed |
| `PUT /programmes/:id/accounts`   | opens a programme's two accounts, with its `country`             |
| `POST /allocations`              | waiting gifts → programme fund, decided by finance               |
| `GET /allocations/waiting`       | what waits for a decision, by currency and restriction           |
| `GET /gifts/:donation_id`        | how far payouts have come with a gift                            |
| `POST /refund-holds`             | sets a gift aside for its refund                                 |
| `GET /accounts`                  | every account with its balances                                  |
| `GET /entries/:id`               | one entry with all its lines                                     |
| `GET /accounts/:code`            | an account's balances                                            |
| `GET /accounts/:code/statement`  | its lines with running balances, by period and page              |
| `GET /fx-rates/latest?from=&to=` | the newest rate, in the direction asked for                      |
| `GET /fx-rates/:rate_id`         | one recorded rate                                                |

Who may call what (`src/routes.ts`, proven by `test/access.test.ts`):

| Endpoints                              | Services                  | Roles                                          |
| -------------------------------------- | ------------------------- | ---------------------------------------------- |
| `/postings`                            | `recon-svc`               | none                                           |
| `/funds/*`                             | `payout-svc`              | none                                           |
| `PUT /programmes/...`                  | `registry-svc`            | none                                           |
| `POST /allocations`                    | none                      | `finance_maker`, `finance_approver`            |
| `GET /allocations/waiting`             | none                      | `finance_maker`, `finance_approver`, `auditor` |
| `GET /gifts/...`, `POST /refund-holds` | `donation-svc`            | none                                           |
| `GET /accounts`, `/entries/*`          | none                      | `finance_maker`, `finance_approver`, `auditor` |
| `/accounts/*`                          | `payout-svc`, `recon-svc` | `finance_maker`, `finance_approver`, `auditor` |
| `/fx-rates/*`                          | `payout-svc`              | `finance_maker`, `finance_approver`, `auditor` |

The `GET` endpoints and `POST /allocations` are also reachable through the gateway, under `/api/ledger`. The audit trail names the caller. What the ledger does by itself, such as saving rates, is recorded under its own name.

## How it behaves

- **Repeating is safe.** Each posting has a key: its source and kind, or the `reservation_id` or `attempt_id`. A new entry answers 201; the same one again answers 200 with the first entry; a different one under the same key answers 409 `posting_conflict`.
- **An attempt ends once.** Settle and release share a key, so a transfer is paid or released, never both. That holds for `settle-many` too: each payment in it has its own entry and key, and one that was booked before is left as it is.
- **Funds never go below zero.** Balances are locked while an entry is booked, always in the same order. A fund or float without enough answers 409 `insufficient_funds`.
- **Conversions are checked.** The two amounts through `fx_clearing` must be worth the same at the named rate. A one-cent difference between a transfer's share of its batch and its own conversion goes to `fx_rounding`.
- **Gifts** arrive as events on `donation.events` (`src/donations.ts`): the whole gift goes to `unallocated_donations`, the gateway's fee to `processing_fees`, and refunds and disputes take the gift out again. An event the books refuse goes to `dlq.ledger-svc` with an error in the log; while the database is down, events wait.
- **Every gift is followed on its own** (`src/gifts.ts`). `unallocated_donations` is one pool per currency, so beside it the ledger keeps what is left of each gift and where its donor allows it to go. `/postings` may not touch that pool.
- **A restricted gift goes to its programme by itself** (`src/allocations.ts`), within seconds: to the programme it names, or to the only programme of its country. A country with two programmes, or none, waits for finance, and so do unrestricted gifts.
- **Finance allocates the rest** with `POST /allocations`: an `allocation_id` of the caller's choosing, a programme, an amount and a reason. The money comes first from gifts given for that programme or its country, then from unrestricted ones, each oldest first. A gift for another place is never used. One allocation draws from at most 1,000 gifts.
- **Allocations are in US dollars** at the newest rate, whose id is recorded. Each gift is worth its own conversion, and the total is converted once; the cents by which they differ go to `fx_rounding`. `allocation.made` on `allocation.events` names every gift and its worth.
- **Refunds are held first** (`src/refunds.ts`, ADR-0007). `POST /refund-holds` takes a gift back from its programme at the rate it came, and moves it to `refund_clearing`, all in one transaction. When `donation.refunded` arrives it is booked; `donation.refund_failed` releases it. `allocation.reversed` says that the programme is short of it again.
- **Payouts use the oldest gifts first.** That decides whether a gift is `not_started`, `pending` or `disbursed`. What has been used can only be paid back from `general_reserve`, which `recon-svc` fills with our own money.
- **Disputes are stricter** (D22). A dispute of an allocated gift is refused and goes to `dlq.ledger-svc`, for a person. So is a refund made in PayPal's own dashboard after a payout used the gift. Other donors' money never pays for either.
- **Other code in this service** books through `postEntry(client, …)`, or `postEntries` for several at once, inside its own transaction, and says who asked for it.

**Rail floats:** nothing books what finance pays in to a rail until PLAN 4.1. For the demo, `npm run seed:demo` puts the worth of 10,000 dollars on every rail, once, out of `general_reserve:USD` (`seed/floats.ts`; refused in production). When a float runs out, payments still arrive but wait to be booked.

Rates are snapshots against the US dollar that never change. The seeded demo rates are always there; `FX_PROVIDER=open-er-api` adds real daily ones.

Every day at 01:00 UTC, and at start, the service adds up every line and compares the result with the cached balances. It also checks that what is left of all gifts is what `unallocated_donations` holds. A difference is logged as an error and shown by the metric `ledger_balance_check_problems`, which should always be 0.

The code: `src/posting.ts` is the only way into the books. `src/chart.ts` lists the accounts, `src/gifts.ts` follows each gift, `src/allocations.ts` gives them to programmes, `src/refunds.ts` gives them back, `src/funds.ts` moves payout money, `src/fx.ts` keeps rates, `src/accounts.ts` reads, `src/nightly.ts` runs the daily jobs, `src/routes.ts` is the API and `src/server.ts` wires it together.

## What the database enforces

These hold whatever the service does; `test/schema.test.ts` proves each one at SQL level.

- An entry has at least two lines, and debits equal credits in each currency. Checked when the transaction commits.
- An entry that spans currencies names its FX rate.
- Lines are added only by the transaction that posted the entry. Accounts, rates, entries and lines are never updated, deleted or truncated; corrections are reversing entries.
- A posting is booked once per `(source_type, source_id, posting_kind)`.
- An account is used only in currencies it has been opened in: opening one means a row in `accounts` and one in `account_balances` per currency.
- A balance goes below zero only on accounts marked `may_overdraw`.
- What is left of a gift and what was allocated of it are never below zero, and together never more than the gift.

`account_balances` is a cache: `src/posting.ts` updates it in the same transaction as the lines, and the daily check compares the two. The check on an entry runs once per line, so an entry of 1,000 lines takes about a second to commit; a usual one takes a few milliseconds.
