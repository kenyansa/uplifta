# recon-svc

Reconciliation (§8.5, ADR-0012). Each night it holds every provider's statement against our payments and the ledger, and opens a case for finance where they do not agree. Runs on port 4007, with its own database and role, `recon_svc` (ADR-0001).

```sh
npm run dev -w @uplifta/recon-svc   # needs `npm run infra:up`
npm test -- --project recon-svc     # needs Docker
```

| Path                              | Who                                    | What                                                                   |
| --------------------------------- | -------------------------------------- | ---------------------------------------------------------------------- |
| `GET /cases`, `/cases/:id`        | finance, `auditor`                     | the queue, soonest due first (`?status=unresolved`), or one case       |
| `POST /cases/:id/take`            | finance                                | takes it from the queue; whoever takes it owns it (D38)                |
| `POST /cases/:id/explain`         | its owner                              | settles it without money, with a reason                                |
| `POST /cases/:id/adjustments`     | its owner, a `finance_maker`           | proposes money to move, a loss or a gain, with a reason (D37)          |
| `POST /adjustments/:id/decisions` | a `finance_approver`, not who proposed | approves (the ledger posts it) or rejects it, with a reason            |
| `GET /report`                     | finance, `auditor`                     | match rate per rail, open cases by age and kind, value at risk         |
| `POST /days/:rail/:day/match`     | finance                                | reads a day's statement if need be, and matches it, as each night does |
| `/health`, `/ready`, `/metrics`   | anyone                                 | as every service                                                       |

## The three sides

- **Ours and the ledger's**, from their events through the inbox (D36): `payout.transfer_changed` v3 carries every attempt of a payment with our reference and the rail's id; `ledger.entry.posted` says how each attempt's reservation was closed, paid from the rail's float or released. Late and repeated news never sets a payment back. Nothing is read from their databases; the copy can be rebuilt by replaying the topics.
- **The rail's**: each day's statement, read once and kept as it came, from the rail simulator, or from payout-svc for the rails in `PAYOUT_SANDBOXES` (D39). Days are the rail's own, by its clocks.

## Matching a day

Each line of the statement is held against the attempt with its reference and the ledger's entry for that attempt. Our payments of the day, by our record or the ledger's, that no statement has are missing on the rail. A payment confirmed in the day's last hour belongs to the next day's statement.

| Case                | When                                                                         | Due            |
| ------------------- | ---------------------------------------------------------------------------- | -------------- |
| `duplicate_on_rail` | two of the rail's ids for one reference, or two attempts of one payment paid | 1 working day  |
| `amount_mismatch`   | the rail paid another amount than we ordered, or the ledger booked another   | 1 working day  |
| `missing_on_rail`   | we or the ledger hold it as paid; no statement has it                        | 3 working days |
| `missing_in_ledger` | the rail paid it, the ledger never booked it, or the reference is not ours   | 3 working days |
| `status_mismatch`   | the rail paid an attempt we hold as failed, or one whose money went back     | 3 working days |

Working days are Monday to Friday, in UTC. A day matched again opens no case twice, and a case stays for a person even when the sides later agree. Each night (02:00 UTC, and on start) the last three ended days of every rail are read and matched.

## Adjustments (D37)

Between the rail's float and `general_reserve`: a loss when the float holds less than the books say, a gain when it holds more. In a currency with no reserve of its own (UGX, TZS, MWK, BWP), it goes to the dollar reserve through `fx_clearing` at the ledger's latest rate. The ledger posts it once, keyed by the adjustment's id, before anything here changes; a refusal changes nothing. Every step, from a case opened to an adjustment approved, is audited.

- `src/copies.ts`: the copy of both our sides. `src/statements.ts`: reading statements. `src/match.ts`: the match. `src/cases.ts`: cases, adjustments, the report. `src/nightly.ts`: each night.
