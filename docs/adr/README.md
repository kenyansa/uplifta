# Architecture decision records

Each ADR records one significant decision: the forces behind it, what was decided, what it costs, and what was rejected and why. CLAUDE.md is the requirements spec; ADRs explain the reasoning behind its architecture.

Rules (CLAUDE.md §18):

- A new architecture decision, or a change to one, gets an ADR, and is agreed with the project owner first.
- ADRs are not rewritten after acceptance. A changed decision gets a new ADR that supersedes the old one, and the old one's status says so.
- Start from [`template.md`](template.md). Every ADR must have the sections Context, Decision, Consequences and Alternatives considered; `scripts/adr.test.ts` checks this and that the ADR is listed below.

| ADR                                                              | Title                                                                          | Status   |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------ | -------- |
| [ADR-0001](0001-service-boundaries.md)                           | Split the backend into services only on trust and failure boundaries           | Accepted |
| [ADR-0002](0002-kafka-events-rabbitmq-commands.md)               | Kafka for events, RabbitMQ for commands                                        | Accepted |
| [ADR-0003](0003-money-as-integer-minor-units.md)                 | Represent money as integer minor units with an explicit currency               | Accepted |
| [ADR-0004](0004-transactional-outbox-and-inbox.md)               | Transactional outbox for publishing, inbox for consuming                       | Accepted |
| [ADR-0005](0005-unknown-outcome-rule.md)                         | A payout with an unknown outcome is never retried until its status is known    | Accepted |
| [ADR-0006](0006-users-are-checked-at-the-edge.md)                | Check users at the gateway, and pass a signed context to services              | Accepted |
| [ADR-0007](0007-refunds-are-held-by-the-ledger-first.md)         | Hold a refund in the ledger before asking the gateway for it                   | Accepted |
| [ADR-0008](0008-donors-sign-in-by-emailed-link.md)               | Sign donors in by an emailed link, from a service of our own                   | Accepted |
| [ADR-0009](0009-similar-people-are-found-in-the-vault.md)        | Find similar people inside the vault, by place and by keyed lookups            | Accepted |
| [ADR-0010](0010-files-are-kept-by-the-vault.md)                  | Keep beneficiaries' files in the vault, encrypted in its own database          | Accepted |
| [ADR-0011](0011-staff-read-personal-data-through-the-gateway.md) | Let staff read personal data through the gateway, which keeps no copy          | Accepted |
| [ADR-0012](0012-reconciliation-keeps-its-own-copy.md)            | Reconcile from recon-svc's own copy of events, and resolve by maker-checker    | Accepted |
| [ADR-0013](0013-grievances-are-kept-by-the-registry.md)          | Grievances are kept by the registry, and allegations against staff by one role | Accepted |
| [ADR-0014](0014-insights-are-read-models-of-events.md)           | Insights are read models of events, with money from the ledger's lines         | Accepted |
| [ADR-0015](0015-cloudfront-reaches-the-demo-from-inside.md)      | On AWS, CloudFront reaches the demo from inside its network                    | Accepted |
| [ADR-0016](0016-each-service-signs-in-to-the-brokers.md)         | Each service signs in to the brokers, and writes only its own topics           | Accepted |
| [ADR-0017](0017-postgres-keeps-the-time-of-a-retry.md)           | Postgres keeps the time of a retry, not RabbitMQ                               | Proposed |
