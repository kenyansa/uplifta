# ADR-0016: Each service signs in to the brokers, and writes only its own topics

- **Status:** Accepted
- **Date:** 2026-12-26
- **Spec:** CLAUDE.md §4, §5.4, §12, §14.2; closes S3 in `docs/threat-model.md`

## Context

Kafka asks nobody who they are, and RabbitMQ has one user for everything. Whoever reaches Kafka can write a `donation.succeeded` that the ledger books, or an audit event about something that never happened. The threat model has this as S3, its one open high finding.

What the code does today:

- **Every event topic but one has a single service that writes it.** The exception is `audit.events`, which nine services write.
- **Only `payout-svc` uses RabbitMQ**, and everything it declares there is named `payout.…`.
- Producers are idempotent, and nothing creates a topic on first use.

And what the brokers allow:

- MSK Serverless takes IAM only. It does not support Kafka's own access lists.
- Redpanda has passwords (SCRAM) and access lists in its free edition. Sign-in by token (OIDC) and roles need a licence.
- `@platformatic/kafka`, our client, supports SCRAM and the token sign-in that MSK's IAM uses.

So one mechanism cannot serve both places, but one set of rules can.

## Decision

1. **One table says who may write and who may read each topic.** It is typed data in `packages/contracts`, beside the list of topics:

   | Topic                         | Writes              | Reads                          |
   | ----------------------------- | ------------------- | ------------------------------ |
   | `donation.events`             | `donation-svc`      | ledger, risk, notify, insights |
   | `ledger.entries`              | `ledger-svc`        | recon, insights                |
   | `allocation.events`           | `ledger-svc`        | insights                       |
   | `registry.beneficiary.events` | `registry-svc`      | risk, insights                 |
   | `grievance.events`            | `registry-svc`      | nobody yet                     |
   | `payout.batch.events`         | `payout-svc`        | nobody yet                     |
   | `payout.transfer.events`      | `payout-svc`        | risk, recon, notify, insights  |
   | `risk.decisions`              | `risk-svc`          | insights                       |
   | `recon.exceptions`            | `recon-svc`         | insights                       |
   | `field.sync.events`           | nobody yet          | nobody yet                     |
   | `audit.events`                | the nine that audit | `audit-svc`                    |
   | `dlq.<consumer>`              | that consumer       | people only                    |

   A consumer may join only groups that begin with its own service's name. Everything not in the table is refused. No service may create, change or delete a topic.

2. **Both brokers' rules are made from that table**, never written by hand: access lists for Redpanda, and one IAM policy for each service's task role on AWS. A test fails if the policies in Terraform differ from the table. The topics that `infra:up` creates come from it too.

3. **Kafka locally and on the AWS demo:** one SCRAM user for each service, with its own generated password, and authorization on. A service is given only its own password. Redpanda's admin API asks for a sign-in as well, or whoever reached it could make themselves a user.

4. **Kafka on `production-shape`:** each ECS task role signs in with IAM over TLS. There is no Kafka password to keep or to rotate.

5. **RabbitMQ, everywhere:** `payout-svc` has a user of its own that can touch only names beginning `payout.`. The administrator is another user, whose password no service gets. On Amazon MQ both passwords are in Secrets Manager, and the connection uses TLS.

6. **In production a service does not start without a sign-in** for the brokers it uses, as with its database today.

7. **Proven against real brokers.** For each service, a test with Redpanda signs in and tries every topic: it can write and read what the table says and is refused everything else. The same is done for RabbitMQ. Without a sign-in, nothing works.

## Consequences

- A forged gift now needs `donation-svc`'s own credentials, not just a way into the network.
- Adding a consumer or a topic means changing the table first. A forgotten line shows as a refusal in tests, not as a silent gap.
- **`audit.events` is only partly protected.** Any of its nine writers could still write an event in another's name, because the broker sees who writes to a topic but not what the event says. This stays in the threat model as a finding of its own, at medium. Signing each audit event with the service's key would close it, and can be added without changing anything here.
- IAM's permission for idempotent writes is given for the whole cluster, not for a topic. It lets nobody write to a topic they could not write to before.
- **The IAM half is checked but not proven.** Without an AWS account, tests can show that the policies match the table, not that MSK accepts them.
- One more dependency, AWS's signer for MSK, used only on `production-shape`.
- Existing local volumes get their users on the next `infra:up`. Every developer tool that reaches Kafka, such as the console, needs a user too.
- Traffic is still not encrypted locally and on the demo (S4), where it stays inside one machine.

## Alternatives considered

- **Only on `production-shape`, leaving local as it is.** Less work, but that profile is rarely applied, so the rules would never be tried by a running system. The first sign of a missing permission would be in production.
- **MSK provisioned instead of Serverless, with SCRAM and access lists as in Redpanda.** One mechanism in both places. It means passwords to keep and rotate, brokers to size, and a change to §14.2.
- **A client certificate for each service.** Works with Redpanda, not with MSK Serverless, and needs a certificate authority of our own.
- **Sign every event, and leave the brokers open.** Forgeries would be refused by the reader, but anybody could still read every topic or flood it. Useful later for `audit.events`, on top of this.
- **Network rules alone.** That is today's position: one service taken over is enough to forge anything.
