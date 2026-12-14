# ADR-0002: Kafka for events, RabbitMQ for commands

- **Status:** Accepted
- **Date:** 2026-12-14
- **Spec:** CLAUDE.md §4, §5.3, §8.4, §12 (D4)

## Context

Uplifta moves two different kinds of message, and they want different things from a broker.

**Events: facts about what happened.** `donation.succeeded`, `ledger.entry.posted`, `beneficiary.verified`, `transfer.confirmed`. Many services react to the same event (ledger, audit, insights, notify). They need:

- a durable, ordered history per aggregate (a beneficiary's events must not be applied out of order);
- **replay**: `insights-svc` read models and the audit stream must be rebuildable from history (§10, §5.6);
- many independent consumers, each at its own pace.

**Commands: work that one worker must do next.** "Send transfer T to M-Pesa." They need:

- one queue per rail, so a slow or broken rail does not hold up the others (§8.4);
- per-message delays for retries with backoff and jitter, and for status queries on unknown outcomes (ADR-0005);
- limited concurrency per rail, and dead-letter queues for messages that keep failing;
- no head-of-line blocking: one transfer waiting 30 seconds on a telco must not stop the transfers behind it.

D4 decided to use both brokers. This ADR records why, and the rule for which one a message goes to.

## Decision

1. **Kafka carries events.** Locally Redpanda (Kafka API compatible, single binary, light enough for a laptop); in the `production-shape` AWS profile, MSK Serverless.
   - Topics as in CLAUDE.md §12. Every message uses the shared envelope (`event_id` UUIDv7, `type`, `version`, `aggregate_id`, `aggregate_version`, `trace_id`, payload with tokens only) from `packages/contracts`.
   - **The message key is `aggregate_id`**, so all events for one aggregate land in one partition, in order.
   - Retention is long enough to rebuild read models in the demo; the audit service's own hash-chained table, not Kafka, is the permanent record.
2. **RabbitMQ carries commands.** Locally the official image with management and the delayed-message plugin; in `production-shape`, Amazon MQ for RabbitMQ.
   - One work queue per rail (e.g. `payout.mpesa-ke`, `payout.mtn-ug`), each with its own dead-letter queue.
   - Delayed retries through the delayed-message exchange, using exponential backoff with jitter.
   - Per-rail concurrency through consumer prefetch; per-rail **rate** limits through a token bucket in Redis (§5.3), because RabbitMQ limits concurrency, not requests per second.
   - Messages are acknowledged only after the work and its database writes have committed.
3. **The rule for choosing.** A **fact** that already happened and that any number of services may react to goes to Kafka. An **instruction** that exactly one worker must carry out, possibly later or again, goes to RabbitMQ. If a message seems to be both, it is two messages: the saga records the fact (Kafka, through the outbox) and issues the command (RabbitMQ).
4. **Neither broker is a source of truth.** Postgres is. Messages are published from the transactional outbox (ADR-0004), delivery is at-least-once on both brokers, and every consumer is idempotent through an inbox table.
5. **Both carry `trace_id`** in message headers, so one trace runs from the donor's click or the approver's click to the rail callback (§5.6).

## Consequences

**Easier**

- Read models and dashboards can be dropped and rebuilt by replaying topics; a new consumer (e.g. a fraud signal) can start from the beginning of history.
- A rail that is down, rate-limited or slow only grows its own queue; other rails and all event consumers are unaffected.
- Retry timing is a property of the message, not a separate retry-topic chain.
- Each broker is used for what it does best, so neither is bent into shape with workarounds.

**Harder, and what we must do about it**

- Two brokers to run, monitor and explain. Mitigated by the shared `packages/outbox` and `packages/inbox`, one Compose file, and Grafana dashboards for consumer lag and queue depth (PLAN 4.5).
- Two client libraries and two sets of failure modes. Both are wrapped once, in shared packages, with tests against real brokers through Testcontainers (PLAN 0.7).
- Kafka orders events only within a partition, and RabbitMQ does not guarantee order after retries. Consumers must not assume global order: they check `aggregate_version` and handle late or duplicate messages (tested, CLAUDE.md §18).
- On the cheap AWS `demo` profile, both brokers run in Docker on one instance, so they share its memory; their limits are set in Compose.
- Managed Kafka and RabbitMQ bill by the hour, which is one reason the `production-shape` profile is applied only briefly (D12, §14.2).

## Alternatives considered

- **Kafka only, with retry topics for commands.** Rejected. Kafka has no per-message delay; delayed retries need a chain of retry topics (5 s, 1 min, 10 min…) that each consumer polls. Within a partition one slow telco call blocks every message behind it, and per-rail concurrency means tuning partition counts per rail. It works, but it rebuilds a task queue on top of a log.
- **RabbitMQ only, including for events.** Rejected. Classic queues delete messages once consumed, so there is no replay to rebuild read models or onboard a new consumer. RabbitMQ Streams do add a replayable log, but Kafka's consumer-group and partition model is the more common, better-understood tool for an event backbone and is the one D4 chose to show.
- **Postgres as the queue (`FOR UPDATE SKIP LOCKED`, e.g. pg-boss).** A strong option at this scale, and we already use the same technique for the outbox relay. Rejected for commands because a 100,000-transfer batch (EGR-7) with per-rail delays and DLQs would be built by hand on tables shared with the service's own data, and because D4 chose to demonstrate both brokers.
- **Cloud-native SQS/SNS or EventBridge.** Rejected: it would tie local development to AWS or to emulators, and the cheap `demo` profile (D12) runs everything in Docker on one instance.
