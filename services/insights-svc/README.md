# insights-svc

Uplifta Insights (§10, ADR-0014): read models built from Kafka events, for the public impact page, donors' "where my gift went" and the staff dashboards. It writes nothing anywhere else and reads no other service's database. Runs on port 4010, with its own database and role, `insights_svc` (ADR-0001).

```sh
npm run dev -w @uplifta/insights-svc       # needs `npm run infra:up`
npm run rebuild -w @uplifta/insights-svc   # with the service stopped: see below
npm test -- --project insights-svc         # needs Docker
```

| Path                            | Who                                      | What                                                                                  |
| ------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------- |
| `GET /impact`                   | anyone                                   | the public figures, per country and in all, small groups hidden (D46)                 |
| `GET /my-gifts`                 | a donor                                  | their own gifts: what each programme received of them, and how much it has paid out   |
| `GET /dashboard`                | every staff role, within their countries | funnel, time to cash, money, rails' success and reconciliation, fraud (D47)           |
| `GET /ledger-flows`             | finance, `auditor`                       | the ledger's lines as Insights summed them, by account, to check against its balances |
| `/health`, `/ready`, `/metrics` | anyone                                   | as every service                                                                      |

## Where the figures come from

- **Money, from the ledger's own lines** (D44): every `ledger.entry.posted` is added to `ledger_flows`, by source, posting kind, account and currency. A programme received what was credited to its fund (by allocation, or any other funding) other than what came back from its own reserve, less what `deallocated` took out for refunds. It delivered what left its reserve when a payment's reservation was closed, less what such a closing gave back to its fund (a release). Raised is what gifts credited to `unallocated_donations`, fees what `processing_fees` and `fee_adjustments` took. The same lines, summed the same way, are the ledger's balances, so what a programme received less what it delivered is always what its fund and reserve hold.
- **Cost per dollar delivered**: fees in dollars, each currency at the average rate its gifts were allocated at, over what was delivered. Fees in a currency no gift was allocated from are listed apart.
- **Counts, the funnel and times**, from domain events: gifts and their donors (`donation.succeeded`), what each programme received of each gift (`allocation.made`, `allocation.reversed`), families' stages (`registry.*`), payments (`payout.transfer_changed`), fraud cases (`risk.case_changed`) and reconciliation (`recon.case_changed`, `recon.run_completed`) (D45). A family's time to cash runs from their approval to their first payment.
- **Fraud-loss rate**: paid to families found to be fraud, of all paid, by country; in all, each country weighed by what it delivered.

Every update gives the same rows whatever order the events come in: news replaces older news by its version, firsts keep the earliest time, and ledger lines are only added, once each, by the inbox. Every other event is parsed and skipped.

## Public figures (D46)

Per country and in all, never finer. A country where fewer than 10 families were paid shows no beneficiary count, amount delivered, time to cash or fraud-loss rate, and neither does any other country whose figures would let those be worked out from the total: the hidden ones together must be 10 or more, or the total is hidden too. What came into a country's programmes is about money, not families, and is always shown.

## Donors

A donor signs in by `signin-svc`, but events name them by donation-svc's id. Insights asks donation-svc for the id of whoever signed in (`GET /donors/:subject`, a route only insights-svc may call) and shows them only their own gifts, by programme, never a family.

## Rebuilding

`npm run rebuild -w @uplifta/insights-svc` empties every read model and the inbox, and moves on to a new consumer group (`insights-svc-g<n>`). Run it with the service stopped; started again, it reads every topic from the start and builds the same models (`test/replay.test.ts`).

- `src/models.ts`: what each event changes. `src/figures.ts`: the figures. `src/suppress.ts`: the small-group rule.
- `src/gifts.ts`: a donor's gifts, and donation-svc's answer for who they are.
- `src/rebuild.ts`: empties the models for a replay.
