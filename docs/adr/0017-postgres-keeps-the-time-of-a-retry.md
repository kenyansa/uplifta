# ADR-0017: Postgres keeps the time of a retry, not RabbitMQ

- **Status:** Accepted
- **Date:** 2026-12-26
- **Spec:** CLAUDE.md §4, §8.3, §8.4, §14.2; replaces the delayed-message exchange of ADR-0002, and leaves the rest of it as it is

## Context

A payment that cannot be sent yet is tried again after 2 seconds to 5 minutes, and a rail that has not said what became of one is asked again after half a minute to a quarter of an hour. ADR-0002 left that waiting to RabbitMQ's delayed-message plugin. That no longer holds:

- **Amazon MQ does not list the plugin** among those it supports. `payout-svc` declares an exchange of the plugin's type when it connects, so on `production-shape` it would never get that far and nobody would be paid.
- **The plugin is no longer maintained.** It rests on a store that RabbitMQ 4.3 removed, so it holds us at 4.2.
- It is the only reason we build a RabbitMQ image of our own.

Meanwhile `payout-svc` already writes each of these times in Postgres: `due_at` for a payment put off, `ask_at` for a question. It looks twice a second for what is due, and uses the times today only to find commands that RabbitMQ lost.

## Decision

1. **Postgres says when, RabbitMQ says who does it.** A command goes to RabbitMQ only when it is to be done now.
2. **To put a payment off**, the worker saves the time and how often it was tried, marks it as not published, and acknowledges the command. The dispatcher publishes it once it is due. Questions to a rail go the same way.
3. **The count of tries moves from the command to the attempt's row**, so that it survives a lost command.
4. **`payout.commands` is replaced by an ordinary direct exchange under a new name**, because an exchange cannot change its type. One queue for each rail, dead-letter queues, prefetch and the pace in Redis stay as they are.
5. **We use RabbitMQ's official image**, without a plugin of others.

The rules of ADR-0005 do not change: a payment with an unknown outcome is asked about, never sent again.

## Consequences

- The same code runs locally, on the demo and on Amazon MQ, and RabbitMQ can be upgraded.
- What waits, and until when, can be seen with a query, and survives the loss of RabbitMQ.
- One write fewer can go wrong: today the time is saved in Postgres and sent to RabbitMQ, and the two can disagree.
- A retry can start up to half a second late, and more when many are due at once, because the dispatcher takes a limited number in each round. Against waits of seconds to minutes that does not matter.
- Retries now depend on the dispatcher running. It already has to run for anything to be paid.
- Payments that were put off still count among the 300 a rail may have in hand, or an outage would have the dispatcher claim a whole batch.
- Commands waiting in the old exchange during the change are lost to RabbitMQ. The migration has those payments sent again when they are due, and questions to a rail are found by the existing sweep.
- A RabbitMQ volume from before keeps the old exchange. It is not used, and RabbitMQ 4.2 starts with it and only warns; delete it before going to 4.3.
- The tests for retries and unknown outcomes and the chaos suite must pass again, with a new one: RabbitMQ loses everything while payments wait, and each is still paid once.

## Alternatives considered

- **Waiting queues with a fixed time each, dead-lettered back to the rail's queue.** What RabbitMQ's team suggests, and it works on Amazon MQ. It needs a queue for each step of each rail, loses the random spread or needs a separate one for it, and keeps the time in two places as today.
- **RabbitMQ's own delays in quorum queues.** Amazon MQ 4.3 has retries with a growing wait, but for messages that are returned, not for a time that we choose; delays for any message come with 4.4. Worth another look when Amazon MQ has it.
- **RabbitMQ on our own instance on AWS, with the plugin.** Keeps the code, but a broker to run and patch, with a plugin that nobody maintains.
- **Do without RabbitMQ.** Postgres could hand out the work as well. ADR-0002 and D4 chose otherwise, and the queues still give each rail its own backlog, concurrency and dead letters.
