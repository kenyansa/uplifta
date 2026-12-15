# ADR-0004: Transactional outbox for publishing, inbox for consuming

- **Status:** Accepted
- **Date:** 2026-12-14
- **Spec:** CLAUDE.md §5.2, §5.3, §12, §13 (Recovery), §18

## Context

Each service owns its own database (ADR-0001), and state changes reach other services as messages on Kafka or RabbitMQ (ADR-0002). That creates the **dual-write problem**: a service must change its database _and_ publish a message, and the two cannot be done atomically.

- **Commit, then publish:** if the process dies between the two, the change is saved but nobody hears about it. A donation is marked succeeded but never booked in the ledger; a transfer is confirmed but the reserve is never settled.
- **Publish, then commit:** if the commit fails, other services act on something that never happened. The ledger books a donation that was rolled back.

On the receiving side, both brokers deliver **at least once**. A consumer that crashes after doing its work but before acknowledging gets the same message again. Webhooks and rail callbacks are replayed by providers too. Without protection, a redelivered `transfer.confirmed` is booked twice.

The spec's recovery target (§13) is: kill any service in the middle of a batch, restart it, and the batch completes with **no duplicates and nothing lost**.

## Decision

1. **Outbox.** Every service that emits messages has an `outbox` table in its own database. A state change and the outbox rows describing it are written **in the same database transaction**. If the transaction commits, the message will be sent; if it rolls back, it never existed.
2. **Relay.** A relay process in each service takes a Postgres advisory lock per `aggregate_id`, claims that aggregate's unsent outbox rows with `SELECT … FOR UPDATE SKIP LOCKED` (so several relay instances can run without sending a row twice in the normal case), publishes them to Kafka or RabbitMQ, waits for the broker's acknowledgement, then marks them sent. Sent rows are pruned after a retention period.
   - Order is kept **per aggregate**: rows for one `aggregate_id` are published in the order they were written, and Kafka messages are keyed by `aggregate_id`. `SKIP LOCKED` alone does not give this: a second relay skips the rows the first has locked and can send a later one before them. The advisory lock lets only one relay at a time work on an aggregate, and the claim also refuses a row while an earlier unsent one for the same aggregate is outside its batch. (Clarified 2026-12-15; the decision is unchanged.)
   - The relay can still publish a row twice (e.g. it dies after the broker acknowledges but before marking the row sent). That is expected; consumers deal with it (point 3).
3. **Inbox.** Every consumer has an `inbox` table keyed by `(consumer, message_id)`. The consumer wrapper, in **one transaction**, inserts the inbox row and runs the handler's database work. If the insert hits the unique key, the message was already processed: the wrapper skips the handler and acknowledges. The broker is acknowledged only after that transaction commits.
4. **Same rule for webhooks and callbacks.** Provider webhooks (PayPal) and rail callbacks are deduplicated the same way, keyed by the provider's event or transaction ID, after their signature or source has been verified (§5.2).
5. **Business uniqueness backs it up.** The inbox stops a message being handled twice; database constraints stop the _effect_ happening twice even if a message arrives with a new ID: one ledger posting per `(source_type, source_id, posting_kind)`, one payout per `(beneficiary_id, programme_cycle_id)` (§5.2).
6. **Ordering is checked, not assumed.** Messages carry `aggregate_version`. A consumer that receives an older version than it has already applied ignores it; one that receives a gap waits, retries later or reads the current state from the owning service, as each consumer's design states.
7. **One implementation.** `packages/outbox` and `packages/inbox` (PLAN 0.7) are the only way services publish and consume. Every consumer is tested with duplicate and out-of-order messages (§18).
8. **Append-only tables are unaffected.** `outbox` and `inbox` are bookkeeping tables, not part of the ledger or audit log, so the relay may mark and prune their rows. The rule against `UPDATE`/`DELETE` applies to ledger and audit tables (§5.6) and is not relaxed.

## Consequences

**Easier**

- No lost messages: a crash at any point leaves either nothing committed or a committed outbox row that the relay will send after restart. This is what makes the §13 recovery test passable.
- No phantom messages: nothing is published for a change that rolled back.
- Duplicate deliveries, provider replays and relay re-sends are harmless by design, so retry policies can be simple and aggressive.
- The outbox doubles as a local log of what a service has announced, which helps debugging.

**Harder, and what we must do about it**

- Messages are sent shortly after the commit, not at the same moment: latency is the relay's poll interval (target well under a second). Nothing user-facing may depend on a message arriving instantly.
- Every service gets two extra tables and a relay loop; the outbox and inbox tables grow and need pruning jobs.
- Consumers must keep their handler's work inside the inbox transaction. Side effects outside the database (calling a rail, sending an SMS) cannot be rolled back, so those go through their own idempotency: our reference on every provider call (§5.2) and the unknown-outcome rule for payouts (ADR-0005).
- Ordering is per aggregate only. Cross-aggregate flows (e.g. a batch and its transfers) are coordinated by the payout saga's persisted state, not by message order.
- The behaviour has to be proven, not assumed: PLAN 0.7 tests a relay killed between commit and publish, a message delivered twice, and two relays running together, against real Postgres and Kafka in Testcontainers.

## Alternatives considered

- **Commit then publish, or publish then commit, with retries.** Rejected: there is always a crash window that loses or invents a message, and in a payment system either one is a wrong balance or a wrong payment.
- **Change data capture (Debezium reading the Postgres WAL).** A strong production option with lower latency and no polling. Rejected for now because it adds Kafka Connect, logical replication setup and another component to run on the single demo instance. The outbox table is kept close to the shape Debezium's outbox event router expects, so the relay could later be replaced by CDC without changing producers.
- **Kafka transactions / exactly-once semantics.** Rejected as a substitute: they make reads and writes _within Kafka_ atomic, but do not cover the Postgres write that is the real state change, and do not apply to RabbitMQ.
- **Two-phase commit (XA) across the database and the broker.** Rejected: Kafka does not take part in XA, it is slow and fragile under failure, and it couples the service's availability to the broker's.
- **Consumers that are "naturally idempotent" without an inbox.** Rejected as the general rule: some handlers can be made idempotent by their own constraints (and point 5 still requires that), but many effects (counters in read models, notifications, saga steps) are not, and a single wrapper is easier to review and test than per-handler reasoning.
