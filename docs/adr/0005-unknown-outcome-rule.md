# ADR-0005: A payout with an unknown outcome is never retried until its status is known

- **Status:** Accepted
- **Date:** 2026-12-14
- **Spec:** CLAUDE.md §1, §5.2, §5.7, §8.2, §8.3, §8.5, §13 (Double payments = 0)

## Context

When `payout-svc` sends a transfer to a mobile-money or bank rail, it often cannot tell what happened:

- The request times out. The rail may have rejected it, never received it, or **already paid the beneficiary**.
- The connection drops after the request was written but before a response arrived.
- The rail accepts the request ("accepted for processing") and promises a callback that arrives late, twice, out of order or never.
- The rail returns a 5xx error after it has already queued the payment internally.

The tempting response, "it failed, try again", is how double payments happen. Real money sent twice to a beneficiary's wallet is rarely recovered, and in a fraud case it goes straight to the fraudster. The spec's target is **zero** double payments across the chaos suite (§13), and §8.3 calls this rule "the main rule against double payment".

The opposite mistake matters too. If a timeout is booked as a failure and the reserved funds are released, the ledger says the money is still in the programme fund when it has in fact left. The books are wrong and the same funds can be reserved again.

Rails differ: most support a status query by the caller's own reference (e.g. MTN MoMo by `X-Reference-Id`; Daraja through its transaction status API, which itself answers asynchronously); not all deduplicate a resubmitted request; some briefly report "not found" for a transaction they have only just received.

## Decision

1. **Our reference on every attempt.** Each attempt to pay a transfer is a row in `transfer_attempts` with its own ID, created and committed **before** the rail is called. That ID is sent as the rail's caller reference (Daraja `OriginatorConversationID`, MTN `X-Reference-Id`, and the equivalent for every adapter). It is how we ask the rail about this attempt later.
2. **Three kinds of outcome.** Every rail response is classified by the adapter as:
   - **Definite success:** the rail confirms the money was paid.
   - **Definite failure:** the rail confirms the transfer failed or was never created, _and_ (for "not found") the attempt is older than that rail's configured minimum age, so a transaction the rail has not yet indexed is not mistaken for a missing one.
   - **Unknown:** anything else. Timeouts, dropped connections, 5xx after sending, unrecognised responses, and an accepted transfer whose callback has not arrived within the rail's deadline.
3. **Unknown means `UNKNOWN`, not `FAILED`.** The transfer moves to `UNKNOWN`. The reserve stays held. The saga schedules **status queries** with the original attempt ID, with backoff, through a delayed RabbitMQ message (ADR-0002).
4. **Only a definite failure allows a retry.** Then, and only then, a **new** attempt with a **new** attempt ID may be made, if the retry policy allows. _Changed on 2026-12-17 (D27):_ the reserve stays held meanwhile, and is released (`FAILED → RESERVE_RELEASED`) only once two people agree that the payment was not made and will not be. Released between two attempts, the money could go to another batch or a refund, and the beneficiary would wait. Retrying never reuses a transfer as if it were fresh.
5. **Still unknown after the window → `MANUAL_REVIEW`.** The reserve stays held, a case is opened with the attempt history, and a person resolves it using the rail's portal or statement. Resolution is approved and audited.
6. **A rail without a status query cannot be retried automatically.** Every unknown on such a rail goes straight to `MANUAL_REVIEW`.
7. **At most one live attempt.** The database allows only one non-final attempt per transfer (a partial unique index), and one payout per `(beneficiary_id, programme_cycle_id)` (§5.2). A bug in the saga cannot create a second concurrent attempt.
8. **Confirmed is final.** A confirmed transfer is never reversed automatically (§8.2). If a success callback arrives for an attempt we had marked failed (the rail changed its mind), the transfer goes to `MANUAL_REVIEW` and a reconciliation case is opened; nothing is reversed or re-sent automatically.
9. **Callbacks are evidence, verified and deduplicated.** Each callback is checked (signature, or source plus a confirming status query where the rail has no signatures) and deduplicated by the rail's transaction ID (ADR-0004) before it can move a transfer's state.
10. **Kill switches do not abandon unknowns.** Pausing a programme, country or rail stops new dispatches immediately, but status queries for `UNKNOWN` transfers continue, so nothing is left half-sent (§1, §5.7).
11. **Reconciliation is the backstop.** The next day's 3-way match (ledger ↔ our transfers ↔ rail statement) catches anything this rule misses, such as a duplicate on the rail or a status mismatch, and opens a case (§8.5).
12. **Proven under chaos.** The rail simulator injects timeouts after acceptance, duplicate and out-of-order callbacks and lost callbacks; the chaos suite requires zero double payments and zero ledger imbalance (§8.4, §13, PLAN 2.6 and 2.11).

## Consequences

**Easier**

- Double payments caused by our retries are ruled out by design, and the remaining risk (a rail that pays twice on its own) is caught by reconciliation.
- The ledger never claims money is in a fund when it may have left: unknown transfers stay reserved.
- Every attempt and every state change has a record, so an auditor can follow exactly why a transfer was or was not retried.

**Harder, and what we must do about it**

- In rare cases a beneficiary waits longer: a transfer can sit in `UNKNOWN` for hours or go to manual review instead of being retried at once. This is a deliberate trade-off: a late payment can be put right, a double payment often cannot. Time in `UNKNOWN` and `MANUAL_REVIEW` is measured on the operations dashboards (PLAN 4.5) and in time-to-cash (§10), so a struggling rail is visible quickly.
- Manual review needs staff, tooling and an audited resolution flow in Uplifta Pay.
- Every rail adapter must implement `queryStatus` and classify responses carefully, including each rail's "not found" timing. Adapters are contract-tested against the simulator (§18).
- Reserved funds tied up in unknown transfers reduce what is available for the next batch until they are resolved.

## Alternatives considered

- **Retry on timeout (with backoff).** Rejected: a timeout says nothing about whether the money moved. This is the usual cause of double payments.
- **Treat a timeout as a failure and release the reserve.** Rejected: if the rail did pay, the ledger is wrong and the same funds can be reserved again; the payment then shows up only at reconciliation, after the damage.
- **Rely on the rail to deduplicate a resubmitted request with the same reference.** Rejected as the main defence: not all rails deduplicate, and those that do use different windows and rules. Where a rail does deduplicate, that is an extra layer, not a replacement.
- **Wait only for callbacks.** Rejected: callbacks get lost, and a transfer would wait forever with no way to find out. Callbacks are used, but status queries are what resolve unknowns.
- **Make unknowns manual review straight away.** Rejected as the default: most unknowns are resolved by one status query a minute later, and sending them all to people would swamp the review queue. It remains the rule for rails without a status query.
