# ADR-0012: Reconcile from recon-svc's own copy of events, and resolve by maker-checker

- **Status:** Accepted
- **Date:** 2026-12-21
- **Spec:** §8.5, §7 LED-2, §5.1, §5.2 (D36–D39)

## Context

Reconciliation (§8.5) matches three sides of every payment: what the ledger booked, what payout-svc recorded, and what the rail's statement says. Each rail adapter can read its statement (`parseStatement`), which lines up payments by our reference and the rail's own id. The rail simulator writes a day's statement for the rails it runs; the real sandboxes (M-Pesa, MTN) have none.

The ledger books each payment attempt as an entry of its own (`payout_attempt`, `reservation_closed`), crediting the rail's float, and announces it on `ledger.entries`. payout-svc announces each transfer's state on `payout.transfer.events`, but without the attempt that paid it, its reference or the rail's id, so a statement line cannot be tied to it from the events alone.

No service reads another's database (§3). An exception may need money to move in the ledger, which is append-only and changes only by new entries (§5.1).

## Decision

1. **recon-svc keeps its own copy of both sides, from events** (D36). A new version of `payout.transfer_changed` carries the payment's attempts as they stand: our reference for each, its state, and the rail's id once it gave one. All of them, not only the one that paid: a statement line may name an attempt that we think failed, or two of one payment. recon-svc takes it and `ledger.entry.posted` through its inbox, as every consumer does, and matches against what it holds. Nothing is asked of payout-svc or the ledger while matching, and the copy can be rebuilt by replaying the topics.
2. **Statements of sandbox rails are built by payout-svc from what the rail told it** (D39), in its callbacks and its answers: our reference, the rail's id, the amount it says it paid and when, as it said them, but never the names a rail may send. They are served for a day in that rail's own format, as the simulator does. They stay the rail's word: our transfer records are not the statement.
3. **Each exception is a case with an owner and an SLA** (D38). Cases land in a finance queue, and whoever takes one owns it. A duplicate on the rail and an amount mismatch, where money may be lost, are due within one working day; missing on the rail, missing in the ledger and a status mismatch within three. Working days are Monday to Friday, in UTC; holidays are not known.
4. **A resolution that moves money is maker-checker** (D37). A finance maker proposes an adjustment with a reason, and another person, a finance approver, approves it. The ledger posts it between the rail's float and `general_reserve`, so a loss or a gain shows in the reserve. Every step, and a resolution without money, is audited.

## Consequences

**Easier**

- Matching is a query of recon-svc's own database; a slow payout-svc or ledger does not stop it.
- The three sides stay independent: the ledger's entries, our records, and the rail's statement or callbacks.

**Harder, and what we must do about it**

- One more event version, which old consumers must keep reading; v2 stays valid.
- recon-svc's copy lags the events. A day is matched only once the ledger and payout-svc have announced it; until then a payment is "not yet seen", not an exception.
- No new ledger account: a difference stays visible only as entries against `general_reserve`, each tied to its case.

## Alternatives considered

- **Ask payout-svc and the ledger over HTTP at match time.** No new event version, but two new query routes, and the match depends on both being up. Rejected.
- **A new `recon_differences:{ccy}` account.** Keeps differences apart from the reserve, but changes LED-2 and needs clearing of its own. Not now.
- **Statements for sandbox rails built from our transfer records.** Two of the three sides would be one. Rejected.
