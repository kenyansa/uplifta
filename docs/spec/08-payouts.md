> Part of the Uplifta spec. [CLAUDE.md](../../CLAUDE.md) holds the always-on rules and the index. Section numbers never change.

## 8. Egress pipeline — Uplifta Pay

### 8.1 Requirements

- **EGR-1** Create a **payout batch** from a programme cycle: beneficiaries × amount in local currency.
- **EGR-2** Batch lifecycle: `draft → risk_screened → approved (maker-checker) → funded → dispatching → completed | partially_failed`. Until it is funded, a batch can also be `cancelled`, with a reason, which frees its beneficiaries for another batch of the cycle (D26).
- **EGR-3** Rails per country (§8.4).
- **EGR-4** One active payout instrument per beneficiary; changes need re-verification (§9).
- **EGR-5** Name check: where the rail supports account-holder lookup, compare it to the registry name; below threshold → hold for review.
- **EGR-6** SMS to the beneficiary on success, in their language, with amount and the grievance number.
- **EGR-7** A **100,000-transfer** batch against the simulator completes within the configured rail limits, with no duplicates.
- **EGR-8** Emergency mode: a programme from a template goes from approved list to dispatch the same day.

### 8.2 The payout saga (per transfer)

Orchestrated by `payout-svc`; state persisted.

```
PENDING ─▶ FUNDS_RESERVED ─▶ RISK_CLEARED ─▶ SUBMITTED ─▶ ACCEPTED_BY_RAIL ─▶ CONFIRMED ─▶ BOOKED
                                                  │                 │
                                                  └──▶ UNKNOWN ─▶ status query ─▶ CONFIRMED | FAILED
                                                                                     │
                                           FAILED ─▶ new attempt | MANUAL_REVIEW
                                           MANUAL_REVIEW ─▶ CONFIRMED | new attempt | FAILED ─▶ RESERVE_RELEASED
```

- Compensation for a transfer that is given up = release the reservation. Until two people agree that it was not paid, it stays reserved, also between attempts (D27): otherwise another batch or a refund could take it, and the beneficiary would wait. A **confirmed** transfer is never reversed automatically; reversals are manual, approved and audited.
- Every attempt is a row in `transfer_attempts`.

### 8.3 The "unknown outcome" rule

A telco timeout is **not** a failure. On timeout or a missing callback after N minutes, the transfer becomes `UNKNOWN` and the saga queries the rail's status endpoint with our original reference. Only a definite "failed / not found" allows a retry. Still unknown after the window → `MANUAL_REVIEW`. **This is the main rule against double payment.**

### 8.4 Rails and sandboxes

`PayoutRail` interface: `submit`, `queryStatus`, `parseCallback`, `lookupAccountName?`, `parseStatement`, `limits()`. One RabbitMQ queue, rate limit, retry policy and DLQ per rail.

| Country | Currency | Rails | Integration |
|---|---|---|---|
| Kenya | KES | M-Pesa (Safaricom) B2C | **Daraja sandbox** |
| | | Airtel Money | **Airtel Africa developer sandbox** |
| | | Bank (PesaLink-style) | Simulator |
| Uganda | UGX | MTN Mobile Money (Disbursements) | **MTN MoMo developer sandbox** |
| | | Airtel Money | **Airtel Africa sandbox** |
| Tanzania | TZS | Vodacom M-Pesa | **Vodacom M-Pesa Open API sandbox** |
| | | Airtel Money | **Airtel Africa sandbox** |
| Malawi | MWK | Airtel Money | **Airtel Africa sandbox** |
| | | TNM Mpamba | Simulator |
| Botswana | BWP | Orange Money | Simulator |
| | | Bank transfer | Simulator |

- **Phase 0 task:** confirm each sandbox's sign-up, approval time, country coverage and callback requirements (public HTTPS URL; use a tunnel locally). Any sandbox that is not available in time falls back to the simulator without changing other code.
- **The simulator is first-class.** It imitates each rail's API shape and adds configurable latency, timeouts after acceptance, duplicate callbacks, out-of-order callbacks, insufficient float and name mismatches. Chaos tests run against it.

### 8.5 Reconciliation

- Daily statement ingest per rail (file drop or API) → `rail_statement_lines`. Sandboxes that have no statements get statements built by payout-svc from what they told it (D39); the simulator writes its own rails'.
- **3-way match:** ledger ↔ our transfer records ↔ rail statement.
- Exceptions: missing on rail, missing in ledger, amount mismatch, duplicate on rail, status mismatch. Each opens a **case** with owner, SLA and an audited resolution.
- Cases are taken from a finance queue; who takes one owns it. Due in 1 working day for a duplicate on the rail or an amount mismatch, 3 for the others (D38).
- An adjustment is proposed by a `finance_maker` with a reason and approved by another person, a `finance_approver`; the ledger posts it between the rail's float and `general_reserve` (D37).
- recon-svc matches against its own copy of the ledger's and payout-svc's events; sandbox rails' statements are built by payout-svc from what the rails told it (D36, D39, ADR-0012).
- Report: match rate, open exceptions by age, value at risk.
