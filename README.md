<p align="center">
  <img src="logo/uplifta-logo-full.svg" alt="Uplifta: Empowering lives. Enabling change." width="420">
</p>

<p align="center">
  <a href="https://github.com/kenyansa/uplifta/actions/workflows/ci.yml"><img src="https://github.com/kenyansa/uplifta/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
</p>

# Uplifta

**[Watch the 5-minute demo and see the project page](https://kenyansa.github.io/uplifta/)**

A direct cash transfer platform, modelled on charities such as GiveDirectly. Donors give in their own currency. Verified families in Kenya, Uganda, Tanzania, Malawi and Botswana receive the cash on mobile money or in a bank account.

> [!IMPORTANT]
> **Uplifta is a demonstration and portfolio project.** It runs only against provider sandboxes and a rail simulator. It never moves real money, holds no real beneficiary's data, and is not affiliated with any real organisation. Every person, phone number and payment in it is made up.

The hard part of a platform like this is not taking a card payment. It is making sure that a family **is paid, is paid once, and is paid to the right number**, when the telco times out, a service dies in the middle of a batch, or someone on the inside tries to divert the money. Most of this repository exists to make those three failures impossible, or at least loud.

<p align="center">
  <a href="https://kenyansa.github.io/uplifta/#demo"><img src="site/images/batch.webp" alt="The admin app: a completed payout batch, 30 of 30 families paid, with two approvals" width="800"></a>
</p>

## Contents

- [What it does](#what-it-does)
- [Screens](#screens)
- [How money moves](#how-money-moves)
- [Architecture](#architecture)
- [Safety by design](#safety-by-design)
- [Run it locally](#run-it-locally)
- [The demo](#the-demo)
- [Testing](#testing)
- [Observability](#observability)
- [Repository layout](#repository-layout)
- [Documentation](#documentation)
- [Status](#status)
- [Contributing](#contributing)

## What it does

Uplifta is one platform with modules by role. It has three web apps, and a USSD and SMS channel for beneficiaries, most of whom have feature phones.

| Module          | For                      | What                                                                                                                                                        | Where                                            |
| --------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| **Connect**     | Donors                   | Give by card (PayPal) or M-Pesa, in GBP, USD, EUR, JPY, KES and other majors; receipts, monthly gifts, refunds, "where my gift went", public impact figures | `apps/connect-web`                               |
| **Programmes**  | Programme managers       | Programmes, target areas drawn as H3 cells, cycles, eligibility rules as versioned data                                                                     | `apps/admin-web`                                 |
| **Registry**    | Staff                    | Beneficiary records held as tokens only, search by exact ID or phone, reveals with a reason, duplicates side by side                                        | `apps/admin-web`                                 |
| **Verify**      | Verifiers, risk analysts | Verification against a simulated ID register and the rail's own account name, call-backs, fraud and insider-risk cases                                      | `apps/admin-web`                                 |
| **Pay**         | Finance                  | Payout batches with maker-checker approval, live tracking, unknown-outcome review, reconciliation cases                                                     | `apps/admin-web`                                 |
| **Insights**    | Staff, the public        | Dashboards built from the ledger's own lines; public figures per country with small groups hidden                                                           | `apps/admin-web`, `apps/connect-web`             |
| **Trace**       | Auditors                 | A hash-chained audit log, chain verification, ledger explorer                                                                                               | `apps/admin-web`                                 |
| **Field**       | Field officers           | An offline-first PWA for census, enrollment, consent and photos, encrypted on the phone, with two-way sync                                                  | `apps/field-app`                                 |
| **Beneficiary** | Beneficiaries            | A USSD menu and SMS in English or Swahili: status, last payment, grievances                                                                                 | `services/notify-svc` (Africa's Talking sandbox) |

## Screens

Everybody shown is made up, and staff see personal details only after giving a reason.

|                                                                                                                                |                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| ![The donors' home page](site/images/donate.webp)<br>**Connect:** a donor gives in their own currency                          | ![One payment with a single attempt](site/images/payment.webp)<br>**Pay:** Airtel never answered, so it was asked before anything was sent again |
| ![Two enrollments side by side](site/images/duplicate.webp)<br>**Registry:** a possible duplicate, side by side                | ![A fraud case about a field officer](site/images/fraud-case.webp)<br>**Verify:** an officer who invented five families                          |
| ![A programme and its target area](site/images/programme.webp)<br>**Programmes:** the fund, the people, the area and the rules | ![The audit trail](site/images/audit.webp)<br>**Trace:** who did what, in a hash-chained log                                                     |

<p align="center">
  <img src="site/images/field.webp" alt="The field app without a network, counting a household" width="280"><br>
  <b>Field:</b> counting a household without a network
</p>

## How money moves

1. A donor gives £50 in **Connect**. PayPal's hosted card fields take the card, so Uplifta never sees the card number.
2. The **ledger** books it, double-entry and in minor units, as an unallocated donation in GBP.
3. Finance allocates it to a programme fund at a locked exchange rate. USD is the reporting currency, and every conversion records its rate.
4. **Registry** and **Verify** produce the verified, eligible and approved beneficiaries of a cycle. The person who enrolled someone can never be the one who verifies them.
5. A finance maker prepares a payout batch. Risk screens it, and another person approves it, two people above $600. The ledger then reserves the funds.
6. The payout saga sends each payment over a queue for its rail, at the rail's own pace. It takes the callback and books _reserved → paid_. A payment that cannot be made goes to review, and its reservation is released only when two people agree.
7. Each night, **reconciliation** holds every rail's statement against our own record of the payments and against the ledger. A mismatch opens a case for finance. Everything is visible in **Trace**.

There are eleven payout rails: M-Pesa (Kenya, Tanzania), MTN (Uganda), Airtel (Kenya, Uganda, Tanzania, Malawi), TNM Mpamba (Malawi), Orange (Botswana) and banks in Kenya and Botswana. M-Pesa Kenya (Safaricom Daraja), MTN Uganda and M-Pesa Tanzania (Vodacom) can go to the providers' real sandboxes. The rest, and every chaos test, use `rail-simulator`.

## Architecture

Thirteen TypeScript services, each with its own Postgres database and role. **No service reads another's database.** Services query each other over HTTP and announce state changes as events. They are split only where a trust or failure boundary justifies it ([ADR-0001](docs/adr/0001-service-boundaries.md)).

```mermaid
flowchart LR
  subgraph Apps
    connect[connect-web]
    admin[admin-web]
    field[field-app]
  end
  phone([USSD / SMS])

  connect & admin & field --> gw[api-gateway]
  phone --> notify[notify-svc]

  gw --> donation[donation-svc] & ledger[ledger-svc] & payout[payout-svc] & registry[registry-svc]
  gw --> vault[vault-svc] & recon[recon-svc] & audit[audit-svc] & insights[insights-svc] & signin[signin-svc] & risk[risk-svc]

  donation -- cards --> paypal[(PayPal sandbox)]
  donation -- STK push --> daraja[(Daraja sandbox)]
  payout -- one queue per rail --> rails[(Daraja · MTN · Vodacom sandboxes<br/>rail-simulator)]
  registry --> vault
  notify --> registry

  donation & ledger & payout & registry & risk & recon -. events .-> kafka{{Kafka}}
  kafka -.-> audit & insights & recon & ledger
```

| Service                                               | What it does                                                                                                                         | Why it is separate                                                                             |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| [`api-gateway`](services/api-gateway/README.md)       | The only way in. Checks who is calling, limits how often, makes repeated requests safe, and passes each call on to the right service | One guarded door ([ADR-0006](docs/adr/0006-users-are-checked-at-the-edge.md))                  |
| [`donation-svc`](services/donation-svc/README.md)     | Takes gifts by card (PayPal) and M-Pesa, also monthly ones; receipts and refunds                                                     | Keeps what touches card payments small                                                         |
| [`ledger-svc`](services/ledger-svc/README.md)         | Keeps the books: every cent in and out, double-entry, with exchange rates and each programme's fund                                  | The money truth: append-only, with the strictest permissions                                   |
| [`risk-svc`](services/risk-svc/README.md)             | Screens gifts and payouts, and opens fraud cases about beneficiaries and staff                                                       | Its rules change often. If it is down, payouts stop and donations go on                        |
| [`payout-svc`](services/payout-svc/README.md)         | Prepares batches, collects approvals, pays each family, and asks about every payment whose outcome is unknown                        | Telcos are slow and drop answers; that must not hurt the rest                                  |
| [`registry-svc`](services/registry-svc/README.md)     | Keeps programmes and beneficiaries, from census to approval: field sync, verification, duplicates, eligibility, grievances           | Holds the records of people, as tokens                                                         |
| [`vault-svc`](services/vault-svc/README.md)           | Encrypts names, phones, IDs and photos, gives out tokens for them, and compares people without showing who they are                  | The only one that can open personal data                                                       |
| [`recon-svc`](services/recon-svc/README.md)           | Each night, holds every rail's statement against our payments and the ledger, and opens a case where they differ                     | Batch work, and a second opinion on `payout-svc`                                               |
| [`audit-svc`](services/audit-svc/README.md)           | Writes down who did what, when and why, in a chain that shows any change to it                                                       | No other service can reach what it wrote                                                       |
| [`notify-svc`](services/notify-svc/README.md)         | Sends SMS and emails, and runs the USSD menu for feature phones                                                                      | Talks to outside messaging providers                                                           |
| [`signin-svc`](services/signin-svc/README.md)         | Signs donors in by a link in an email                                                                                                | It can make a donor, never staff ([ADR-0008](docs/adr/0008-donors-sign-in-by-emailed-link.md)) |
| [`insights-svc`](services/insights-svc/README.md)     | Works out the dashboards, the public impact figures and "where my gift went"                                                         | Only reads events, so it can be rebuilt at any time                                            |
| [`rail-simulator`](services/rail-simulator/README.md) | Plays the mobile-money companies and banks that have no public sandbox, and misbehaves on request                                    | Not part of the product: for the demo and the chaos tests                                      |

[docs/architecture.md](docs/architecture.md) says how they work together, with diagrams.

**Technology:** Node.js 24 and strict TypeScript; Fastify and Zod; PostgreSQL 16; Kafka (Redpanda locally) for _what happened_ and RabbitMQ for _what must be done next_ ([ADR-0002](docs/adr/0002-kafka-events-rabbitmq-commands.md)); Redis; HashiCorp Vault; Keycloak for staff; React 19, Vite, Tailwind CSS and TanStack Query for the apps, with Dexie and a service worker in the field app; OpenTelemetry, Prometheus, Loki, Tempo and Grafana; Vitest, Testcontainers, fast-check and Playwright; npm workspaces and Turborepo.

## Safety by design

A bug here is a family that does not get paid, gets paid twice, or gets paid to a fraudster. When beneficiary experience and operational convenience conflict, the beneficiary wins.

- **Money is integers.** Amounts are `BIGINT` minor units with an ISO 4217 code, never floats, and they respect each currency's digits (JPY and UGX have none). All arithmetic goes through `packages/money`, which is tested with property-based tests ([ADR-0003](docs/adr/0003-money-as-integer-minor-units.md)).
- **The ledger and the audit log are append-only.** Corrections are reversing entries. Debits equal credits per currency, enforced by the database. The audit log is hash-chained and anchored daily, so an edited, deleted or replaced row is found.
- **A timeout is not a failure.** A rail that does not answer is asked about the payment, by our own reference, before anything is sent again. Only a definite "failed" or "not found" allows a retry; still unknown after the window, a person decides ([ADR-0005](docs/adr/0005-unknown-outcome-rule.md)).
- **Idempotency everywhere.** Public mutations need an `Idempotency-Key`, and consumers deduplicate through an inbox table. Every state change and its event are written in one transaction ([ADR-0004](docs/adr/0004-transactional-outbox-and-inbox.md)). The database itself allows one payout per beneficiary per cycle.
- **Separation of duties.** The enroller is never the verifier, and the batch maker never the approver. Two approvers are needed above the threshold, and admins cannot approve payments. Nobody on the staff can set a payout number: only independent agents can, each signing it with their own Ed25519 key.
- **Personal data is tokenised.** `vault-svc` encrypts it, and every other service holds tokens only. Personal data never appears in logs or events, every reveal is audited, and card data never touches Uplifta.
- **Kill switches** stop new payments at once for a programme, country or rail, while payments already sent finish safely.

## Run it locally

### What you need

- **Node.js 24** (`.nvmrc`) and **npm 11** or later. npm only: there is no pnpm or Yarn lockfile.
- **Docker** with Compose v2.
- About **8 GB of memory for Docker**. The stack uses about 1.6 GB at rest; on WSL, set `memory=8GB` in `.wslconfig` ([why](infra/README.md#memory)).
- Four cores are enough to develop on, but not to run the stack and the heavy test suites together.

### Start

```sh
git clone https://github.com/kenyansa/uplifta.git
cd uplifta
npm ci

npm run infra:up        # Postgres, Redpanda, RabbitMQ, Redis, Vault, Keycloak, Mailpit, Grafana, …
npm run infra:check     # every container healthy, databases isolated, topics present
```

The first `infra:up` writes a git-ignored `.env` with random local passwords, keys, Vault's unseal key and the demo users' password. **Keep `.env`:** without its unseal key nothing Vault has encrypted can be read again, and only `npm run infra:reset` (which deletes all data) helps.

`donation-svc` needs **PayPal** and **Safaricom Daraja** sandbox keys to start. Both are free; [docs/sandboxes.md](docs/sandboxes.md) says how to get them and every other sandbox key. Put them in `.env`, then:

```sh
npm run sandbox:check   # which sandboxes accept your keys; never prints a key
npm run dev             # every service and app, with reload on change
npm run seed:demo       # in another terminal: programmes, 500 households, donors and funds
```

| Open                         | Address                  | Sign in as                                                                                           |
| ---------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------- |
| Connect (donors)             | <http://localhost:5171>  | a guest, or a donor by emailed link                                                                  |
| Admin (staff)                | <http://localhost:5172>  | a role, e.g. `finance-maker`, with `DEMO_USER_PASSWORD` and the code from `npm run -s token -- code` |
| Field app                    | <http://localhost:5173>  | `field-officer`                                                                                      |
| Mailpit, every email and SMS | <http://localhost:18025> |                                                                                                      |
| Grafana                      | <http://localhost:3300>  | `admin` / `GRAFANA_ADMIN_PASSWORD`                                                                   |
| Redpanda Console             | <http://localhost:18080> |                                                                                                      |
| RabbitMQ                     | <http://localhost:15672> | `uplifta` / `RABBITMQ_PASSWORD`                                                                      |
| Keycloak                     | <http://localhost:8180>  | `admin` / `KEYCLOAK_ADMIN_PASSWORD`                                                                  |

The API gateway listens on <http://127.0.0.1:4000>, and the services on ports from 4001 up. Each role has a demo user named after it (`programme-manager`, `verifier`, `risk-analyst`, `auditor`, `integrity-officer`, …), plus `finance-approver-2` for batches that need two approvers. Staff need a one-time code as well as the password, and each code works once. `npm run -s token -- auditor` prints an access token for calling the gateway by hand. More: [infra/README.md](infra/README.md).

For callbacks from the real sandboxes (Daraja, PayPal webhooks, Africa's Talking), `npm run tunnel` opens a public HTTPS address to the gateway. Stop it when you are done: while it runs, anyone with the address can reach the gateway.

```sh
npm run infra:down      # stop, keep the data
npm run infra:reset     # stop, delete every volume and audit anchor, start fresh
```

## The demo

[docs/demo-script.md](docs/demo-script.md) follows one gift from a donor in Britain to families in Siaya, Kenya, and shows every module on the way:

1. **A donor gives** £50 by card, through PayPal's sandbox.
2. **A field officer** counts and enrolls a household without a network, and sends it once there is one.
3. **A verifier** finds that this ID card was enrolled before and rejects it, then verifies somebody else.
4. **A risk analyst** opens a case about an officer who invented five families.
5. **Finance** allocates the money. One person prepares a batch, two others approve it.
6. **The families are paid**, some through a simulated Airtel that has been told to lose every answer. Those payments show as "Outcome unknown, asking", and each is resolved by a status query, never by sending again.
7. **Reconciliation, Insights and the audit trail** show that the sides agree, where the money went and that no row was touched.

```sh
npm run demo            # all of it in a real browser, with captions, recorded to .data/demo/
npm run demo:tamper     # changes one row in a copy of the audit trail, and finds it
```

It waits for what each step should lead to, so a demo that runs to its end has worked. Gifts need the PayPal sandbox keys. Payouts are simulated unless you send them to Safaricom's sandbox, as the script explains.

## Testing

About 2,300 tests: unit, property-based (fast-check) for money and ledger balancing, integration against real Postgres, Kafka, RabbitMQ and Vault in Testcontainers, contract tests for every rail adapter against the simulator, and Playwright journeys through the three apps in a real browser.

| Command                                                                                         | What                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npx vitest run services/<name>`                                                                | One service or package; what to run while working on it                                                                                                                                                                                                                                                                       |
| `npm run typecheck`, `npm run lint`                                                             | Strict TypeScript, ESLint with no warnings, Prettier                                                                                                                                                                                                                                                                          |
| `npm test`                                                                                      | Everything, one project at a time. Run `npm run infra:down` first on a small machine                                                                                                                                                                                                                                          |
| `npm run test:chaos`                                                                            | Six batches of 200 with every rail misbehaving in every way, while services, Kafka and RabbitMQ are killed or frozen mid-batch. Nobody may be paid twice or forgotten, the books must balance, the audit chain must be whole, every dashboard must show it and no money alert may fire. About 20 minutes, with the stack down |
| `npm run test:chaos:large`                                                                      | One batch of 100,000, which takes hours on a laptop; `CHAOS_TRANSFERS=3000` makes it smaller                                                                                                                                                                                                                                  |
| `npm run test:realm`                                                                            | The Keycloak realm's sign-in rules                                                                                                                                                                                                                                                                                            |
| `npm run test:paypal`, `test:daraja`, `test:mtn-payouts`, `test:vodacom-payouts`, `test:sms`, … | Against the providers' real sandboxes, with keys in `.env`; not in CI                                                                                                                                                                                                                                                         |

CI runs lint, typecheck and build; the tests and the realm's tests; both Terraform profiles against a made-up AWS; a scan of our container image for known holes; and a secret scan of the whole history, a check for high or critical advisories, and npm signature verification.

Several suites were checked by planting bugs on purpose (a payment sent twice, a lost audit event, personal data let into an event, an unbalanced ledger entry) and confirming that the tests catch them.

## Observability

Every service exports traces (OpenTelemetry to Tempo), metrics (Prometheus) and JSON logs (pino to Loki), all in Grafana. Four dashboards cover payouts, queues, services and reconciliation. The alerts put money first: books out of balance, a broken audit chain, a late nightly check, a payment paid twice. Then come operations: failing rails, stuck payments, dead letters, backlogs, restarts, errors, latency against the targets and reconciliation. Each alert has a `promtool` unit test in CI and a runbook in [docs/runbooks/alerts.md](docs/runbooks/alerts.md). Locally, Alertmanager emails alerts to Mailpit, so nothing leaves the machine.

## Repository layout

```
apps/        connect-web, admin-web, field-app
services/    the thirteen services above, each with its own README
packages/    money, contracts (events and their frozen schemas), db, outbox, inbox,
             idempotency, logger, service (the Fastify base), auth, audit-client,
             rails (one interface, an adapter per rail), ui (brand tokens), test-utils
infra/       Docker Compose, Postgres, Kafka, RabbitMQ, Keycloak, Grafana and alerts
docs/        architecture.md, spec/, adr/, runbooks/, sandboxes.md, demo-script.md, …
scripts/     infra, demo, tunnel, token, sandbox checks, new:service
site/        the project page, published with GitHub Pages
templates/   the template for a new service (npm run new:service -- <name>)
logo/        the only logo used anywhere
```

## Documentation

- [CLAUDE.md](CLAUDE.md): the rules that apply to every change, the decisions log and the index of the spec.
- [docs/spec/](docs/spec/): the full specification, by section (context, product, cross-cutting rules, donations, ledger, payouts, beneficiaries, insights, brand, events, targets, deployment, demo).
- [docs/architecture.md](docs/architecture.md): how the parts work together, and why, with diagrams.
- [docs/database.md](docs/database.md): every table, with its columns, primary and foreign keys, and how they relate.
- [docs/adr/](docs/adr/README.md): seventeen architecture decision records.
- [docs/threat-model.md](docs/threat-model.md): what could be attacked, what stops it, and every open finding; and [docs/asvs.md](docs/asvs.md), the OWASP ASVS checklist with its gaps.
- [docs/runbooks/](docs/runbooks/): what to do about each [alert](docs/runbooks/alerts.md), and how to change each [key](docs/runbooks/keys.md).
- [PLAN.md](PLAN.md): the delivery plan, step by step, with what each step proved and what it left open.
- Each service, app and most packages has a README with its API, how it works and its limits, for example [ledger-svc](services/ledger-svc/README.md), [payout-svc](services/payout-svc/README.md) and [vault-svc](services/vault-svc/README.md).

## Status

Phases 0 to 4 are done: foundations, money in, money out, knowing the beneficiary with the field app, and closing the loop with reconciliation, more rails, the beneficiary channel, Insights and operations dashboards.

Phase 5, ship and show, is under way. Done: the demo seed's content, a security pass, and the documents. **Written but never run on AWS**, because there is no account yet: the [demo profile](infra/aws/demo/README.md), switched on only for short sessions, the [production-shaped profile](infra/aws/production-shape/README.md), and the pipeline that deploys after CI has passed.

**Known limits** (details in [PLAN.md](PLAN.md)):

- Sending reaches about 11 payments a second over three rails on a four-core development machine, against a target of 50 per rail.
- A batch of 100,000 has not yet been shown to complete. 3,000 have, and the larger run is planned for a bigger cloud instance.
- The Airtel rails stay on the simulator until their sandbox keys come.

Out of scope: real money movement, a production HSM, real biometric matching, tax receipts, GL export, multi-region and native mobile apps.

## Contributing

This is a personal portfolio project, so issues and suggestions are welcome but pull requests may not be merged. If you do change it: work in small [Conventional Commits](https://www.conventionalcommits.org/), keep every commit building with its tests passing, and follow the rules in [CLAUDE.md](CLAUDE.md), especially those on money, personal data and separation of duties. Never commit `.env`, keys or anything with personal data, and use sandbox keys only.
