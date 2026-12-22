# ADR-0014: Insights are read models of events, with money from the ledger's lines

- **Status:** Accepted
- **Date:** 2026-12-22
- **Spec:** §10, §12, §3 (D44–D47)

## Context

§10 asks for public, donor and staff figures, built by `insights-svc` from Kafka and rebuildable by replay. Money is already on `ledger.entries` line by line, and the Prove step of PLAN 4.4 asks that the dashboards match the ledger's totals. Two staff figures have no event yet: open fraud cases live only in `risk-svc`, and reconciliation cases and runs only in `recon-svc`; §12 names `recon.exceptions`, but nothing publishes it. Public figures about a few families can identify them.

## Decision

1. **Money comes from `ledger.entry.posted`** (D44). Insights sums lines by account: raised is what was credited to `unallocated_donations`, delivered is what left `payout_reserved` for a rail's float, fees are `processing_fees` and `fee_adjustments`. The same lines, summed the same way, are the ledger's balances, so the two cannot drift apart. Counts, the funnel and times come from the domain events: donations, allocations, the registry, payout transfers and grievances.
2. **Two new kinds of event** (D45): `risk.case_changed` on `risk.decisions`, and `recon.case_changed` and `recon.run_completed` on `recon.exceptions`, published through each service's outbox. They carry ids, kinds, statuses and counts, never personal data.
3. **Public figures hide small counts** (D46). A figure resting on fewer than 10 beneficiaries is shown as "fewer than 10", and so is one that would let a hidden figure be worked out from the totals. Public figures are only per country and in all; never per area or per programme below that.
4. **A donor sees where their own gifts went, by programme** (D44): what each programme received of each gift, from `allocation.made`, and how much of that programme's money has been delivered. Insights keeps the donor's id from `donation.succeeded` to answer only for them. Never a beneficiary.
5. **Staff read the figures in a new Admin module, Insights** (D47), open to every staff role: only figures, no personal data and nothing to change. Country and programme scopes still apply.
6. **Read models can be dropped and rebuilt.** Each consumer group can be reset to the start of its topics; replay gives the same tables, since every update is keyed by its event and applied once (inbox).

## Consequences

**Easier**

- The Prove step's check is exact: one query on each side.
- Dashboards never query another service's database or slow it down.

**Harder, and what we must do about it**

- Risk and recon must publish events they did not need before, with contract tests.
- Figures lag the events by seconds; dashboards show when they were last brought up to date.
- Suppressing complementary figures needs care and property tests: no hidden count may be worked out from the shown ones.

## Alternatives considered

- **Money from domain events** (`donation.succeeded`, `payout.transfer_changed`). Simpler, but can drift from the ledger. Rejected.
- **Insights asks risk and recon over HTTP.** No new events, but those figures could not be rebuilt by replay. Rejected.
- **A threshold of 5.** More figures for small pilots, less protection. Rejected.
