# Architecture

How Uplifta is built, and why. For what it does, see the [README](../README.md); for each decision in full, the [ADRs](adr/README.md); for what could be attacked, the [threat model](threat-model.md).

**In one paragraph:** a donor's gift is booked in an append-only ledger, given to a programme, and paid to verified families over mobile money or bank. Three failures matter more than all others: a family is not paid, is paid twice, or somebody else is paid. The architecture follows from them. It is split where trust or failure differs, every step can be repeated safely, and what is not known is asked about, never guessed.

It is a demonstration. It runs only against provider sandboxes and simulators, and nobody in it is real.

- [The parts](#the-parts)
- [The way of one dollar](#the-way-of-one-dollar)
- [Never paid twice](#never-paid-twice)
- [Events and commands](#events-and-commands)
- [The ledger](#the-ledger)
- [Who may do what](#who-may-do-what)
- [Personal data](#personal-data)
- [The field app](#the-field-app)
- [Finding out what went wrong](#finding-out-what-went-wrong)
- [Where it runs](#where-it-runs)
- [What it cannot do yet](#what-it-cannot-do-yet)

## The parts

```mermaid
flowchart TB
  donor([Donor]) --> connect[connect-web]
  staff([Staff]) --> admin[admin-web]
  officer([Field officer]) --> field[field-app<br/>works offline]
  family([Beneficiary<br/>USSD, SMS]) --> notify

  connect & admin & field --> gw[api-gateway<br/>the only way in]

  subgraph money [Money]
    donation[donation-svc]
    ledger[(ledger-svc<br/>the money truth)]
    payout[payout-svc<br/>the saga]
    recon[recon-svc]
  end
  subgraph people [People]
    registry[registry-svc]
    vault[(vault-svc<br/>personal data)]
    notify[notify-svc]
    signin[signin-svc]
  end
  subgraph watch [Watching]
    risk[risk-svc]
    audit[(audit-svc<br/>hash chain)]
    insights[insights-svc]
  end

  gw --> money & people & watch
  donation --> risk
  payout --> ledger & risk & registry & vault
  registry --> vault
  notify --> registry & vault
  donation <--> cards[PayPal, M-Pesa]
  payout <--> rails[11 payout rails:<br/>sandboxes or rail-simulator]
```

Thirteen services, in one repository. A service is separate only where one of these differs ([ADR-0001](adr/0001-service-boundaries.md)):

- **Trust.** Only `vault-svc` can open personal data. Only `ledger-svc` writes the books. `signin-svc` can make a donor and never staff.
- **Failure.** Telcos are slow and drop answers, so `payout-svc` and its backlogs stand apart from donations. If `risk-svc` is down, payouts stop, and donations and the ledger go on.

Everything else stays together: exchange rates live in the ledger, programmes and eligibility rules in the registry.

**Each service has its own database, and no service reads another's.** They ask each other over HTTP, each call signed with the caller's own key, and tell each other what happened through events.

## The way of one dollar

```mermaid
sequenceDiagram
  autonumber
  actor D as Donor
  participant DS as donation-svc
  participant L as ledger-svc
  actor F as Finance
  participant P as payout-svc
  participant R as risk-svc
  participant T as Rail
  participant RC as recon-svc

  D->>DS: £50, card typed into PayPal's own fields
  DS->>R: is this gift all right?
  DS-)L: donation.succeeded
  L->>L: book it, unallocated, in pounds
  F->>L: allocate it to Siaya, at a rate that is recorded
  F->>P: one person prepares a batch
  P->>R: screen every payment
  F->>P: another approves, two above $600
  P->>L: reserve the batch's money, under lock
  loop each payment, at the rail's own pace
    P->>T: pay, with our own reference
    T--)P: paid
    P->>L: book it: reserved → paid
  end
  Note over RC,T: each night
  RC->>T: the day's statement
  RC->>RC: statement ↔ payments ↔ ledger
```

Families come into a batch by another way: counted, enrolled, looked for among all others, verified by somebody else, found eligible, and approved. Their payout number is registered by an independent agent who signs it. Nobody on the staff can set one.

## Never paid twice

This is the heart of it ([ADR-0005](adr/0005-unknown-outcome-rule.md)). A telco that does not answer may well have paid. So a time-out is not a failure: it is an **unknown outcome**, and is asked about before anything is sent again.

```mermaid
stateDiagram-v2
  [*] --> FundsReserved: the batch is funded
  FundsReserved --> RiskCleared
  RiskCleared --> Submitted: sent, with our reference
  Submitted --> Accepted: the rail took it
  Submitted --> Unknown: no answer
  Accepted --> Confirmed: callback
  Accepted --> Unknown: no callback
  Unknown --> Confirmed: asked: it was paid
  Unknown --> Failed: asked: it was not
  Unknown --> ManualReview: still unknown after 6 hours
  Accepted --> Failed
  Failed --> RiskCleared: a new attempt
  Failed --> ManualReview: after 3 attempts
  ManualReview --> Confirmed: two people agree it was paid
  ManualReview --> Released: two people agree it was not
  Confirmed --> Booked
  Booked --> [*]
  Released --> [*]
```

_Simplified: the exact states are in [spec §8.2](spec/08-payouts.md)._

Several things hold this up, so that one bug is not enough to break it:

| What could go wrong                                | What stops it                                                                      |
| -------------------------------------------------- | ---------------------------------------------------------------------------------- |
| The rail never answers                             | It is asked, by our reference. Only "failed" or "not found" allows another attempt |
| The service dies between sending and writing       | The attempt was written first, so it is found again and asked about                |
| The same command, event or callback comes twice    | An inbox of what was handled; state changes that name the state they expect        |
| Two batches for one cycle                          | The database allows one payout for each beneficiary and cycle                      |
| The money is given to somebody else while we retry | It stays reserved until two people agree that it was not paid (D27)                |
| A rail pays twice on its own                       | Reconciliation finds two of the rail's ids for one reference, and opens a case     |

The chaos suite tries to break it: every rail misbehaves in every way at once, while services, Kafka and RabbitMQ are killed in the middle of a batch. Nobody may be paid twice or forgotten, and the books must balance.

## Events and commands

There are two brokers because they answer two questions ([ADR-0002](adr/0002-kafka-events-rabbitmq-commands.md)):

- **Kafka: what happened?** A log that is kept and can be read again. The audit trail, Insights and reconciliation are built from it, and can be built anew.
- **RabbitMQ: what is to be done next?** One queue for each rail, at that rail's pace, with its own dead letters. It gets a command only when it is due: Postgres keeps the time of a retry ([ADR-0017](adr/0017-postgres-keeps-the-time-of-a-retry.md)).

```mermaid
flowchart LR
  subgraph one [One transaction]
    state[(state)] ~~~ outbox[(outbox)]
  end
  outbox -- relay --> kafka{{Kafka}}
  kafka --> inbox
  subgraph two [One transaction]
    inbox[(inbox:<br/>seen before?)] ~~~ change[(their state)]
  end
```

A change and its event are written together, or neither is ([ADR-0004](adr/0004-transactional-outbox-and-inbox.md)). An event can come twice, and then does nothing the second time. Each service signs in to the brokers and may write only its own topics ([ADR-0016](adr/0016-each-service-signs-in-to-the-brokers.md)). Events carry tokens, never personal data.

## The ledger

Double-entry, append-only, and small. **Debits equal credits for each currency, and the database itself checks it.** A mistake is corrected by a reversing entry; an `UPDATE` is refused.

- **Money is whole numbers of the smallest unit** with a currency, never a float ([ADR-0003](adr/0003-money-as-integer-minor-units.md)). The yen and the Ugandan shilling have no smaller unit, and that is respected.
- **Every conversion records its rate**, and what rounding leaves over goes to an account of its own.
- **Whether there is enough money is asked under lock**, so two batches cannot both have the last dollar.
- **A refund is held here first**, before PayPal is asked for it ([ADR-0007](adr/0007-refunds-are-held-by-the-ledger-first.md)).

## Who may do what

Users are checked once, at the gateway. It passes each call on with a signed context that lives for a minute and is good for one service only ([ADR-0006](adr/0006-users-are-checked-at-the-edge.md)). The service that owns a record then decides, because only it knows who made it.

| Two people for                | Who                                                                       |
| ----------------------------- | ------------------------------------------------------------------------- |
| A beneficiary                 | whoever enrolls is never who verifies                                     |
| A payout batch                | whoever prepares is never who approves; above $600 it takes two approvers |
| A payment that is given up    | one proposes, another agrees                                              |
| A reconciliation adjustment   | a maker proposes, an approver approves                                    |
| An agent who registers phones | one proposes, a risk analyst approves                                     |

Administrators can approve none of these. An allegation against staff is read by integrity officers alone.

**Everything leaves a trace.** `audit-svc` puts every change into a chain in which each row's hash covers the one before. A changed, removed or replaced row is found and named, and each day the newest hash is stored outside the database.

## Personal data

`vault-svc` encrypts every name, phone, ID number, birth date, place and photo with a key of its own, and that key with a master key that never leaves HashiCorp Vault. All other services hold tokens such as `tok_phone_…`.

- **Only these may open something:** `payout-svc` a number when it pays, `notify-svc` a phone when it writes to it, and staff, by role, where they work, with a reason. Each time is audited before the value leaves.
- **Duplicates are found without showing names.** Names are compared inside the vault, which gives back a score ([ADR-0009](adr/0009-similar-people-are-found-in-the-vault.md)). People decide; nobody is merged.
- **Card numbers never reach us.** They are typed into PayPal's own fields.

How to change each key: [the runbook on keys](runbooks/keys.md).

## The field app

Families live where the network does not. The field app is a web app that works for days without one. What it holds is encrypted on the phone, behind a PIN that wipes it after ten wrong tries.

When there is a network, records go up in small pieces that can be cut off anywhere and carried on. Every correction says which version it was made from. If somebody else changed the record meanwhile, a person decides, and neither version is lost.

## Finding out what went wrong

- **One trace id** follows a request from the gateway through HTTP, Kafka and RabbitMQ, in traces (Tempo), logs (Loki) and the audit trail.
- **Alerts put money first:** books that do not balance, a broken chain, somebody paid twice. Each has [a runbook](runbooks/alerts.md).
- **Every night** the ledger adds itself up, the audit chain is walked, and each rail's statement is held against our payments and the ledger ([ADR-0012](adr/0012-reconciliation-keeps-its-own-copy.md)).

## Where it runs

| Where                                                              | What for                           | What it is                                                                        | State                                    |
| ------------------------------------------------------------------ | ---------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------- |
| Your machine                                                       | Development, and the demo          | Docker Compose, and `npm run dev`                                                 | in daily use                             |
| AWS, [`demo`](../infra/aws/demo/README.md)                         | Showing it to somebody for an hour | The same Compose stack on one instance; the web apps on CloudFront                | written and tested, **never applied**    |
| AWS, [`production-shape`](../infra/aws/production-shape/README.md) | What a real organisation would run | Fargate in three zones, RDS, MSK Serverless, Amazon MQ, ElastiCache, KMS, Cognito | valid Terraform, **could not run as is** |

**Why two on AWS?** Managed Kafka, RabbitMQ, databases and NAT gateways bill by the hour, used or not: hundreds of dollars a month for something that is looked at now and then. The `demo` profile has one instance that is started for a demo and stops itself after four hours. Stopped, it costs about $3 to $4 a month. It gives up what a demo does not need: a second copy of anything, and encryption between services that share one machine.

`production-shape` shows what that gives up: private subnets, a role and secrets for each service, TLS between them, copies in several zones. Its README lists what the services still lack to run on it.

**Getting there** is a job at the end of CI. GitHub signs in to AWS with a token that lives for one run, so no AWS key is stored. It waits for an account.

## What it cannot do yet

- **Speed.** Sending reaches about 11 payments a second over three rails on a four-core machine; the target is 50 for each rail. A batch of 3,000 is proven, one of 100,000 is not.
- **Airtel** stays simulated until its sandbox keys come.
- **AWS** is unproven, as above.
- **One service could write an audit event in another's name.** Nine may write to that topic (S13 in the threat model).
- **How long people's records are kept** is not decided, so nothing deletes them yet (S7).
