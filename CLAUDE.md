# UPLIFTA — Direct Cash Transfer Platform

> **Empowering lives. Enabling change.**

A **demo and portfolio platform** modelled on a direct-cash charity (GiveDirectly-style): donors give in their own currency, and verified families in Kenya, Uganda, Tanzania, Malawi and Botswana receive cash on mobile money or bank. It runs **only against provider sandboxes and simulators**. It never moves real money, never uses real beneficiary data, and is not affiliated with any real organisation. Quality of engineering *and* of presentation both matter.

This file holds the rules that apply to **every** task. The full spec is this file plus [`docs/spec/`](docs/spec/); `PLAN.md` is derived from it. If code and the spec disagree, stop and ask. Do not quietly change the spec.

## Spec index: read the file before working on its topic

Files are named by section number, so `§8.3` is in `docs/spec/08-payouts.md`. Sections 0, 3, 4 and 17–20 are in this file.

| Working on | Read |
|---|---|
| Why the rules exist; lessons from real programmes | `docs/spec/01-context.md` (§1) |
| Modules, apps, the flow of one dollar | `docs/spec/02-product.md` (§2) |
| **Anything touching money, concurrency, auth, PII, audit or logging** | `docs/spec/05-cross-cutting.md` (§5) |
| Donations, PayPal, M-Pesa STK, donor risk | `docs/spec/06-donations.md` (§6) |
| Ledger, accounts, FX postings | `docs/spec/07-ledger.md` (§7) |
| Payout batches, saga, rails, sandboxes, reconciliation | `docs/spec/08-payouts.md` (§8) |
| Registry, verification, dedup, field app and sync, fraud signals | `docs/spec/09-beneficiaries.md` (§9) |
| Dashboards, public impact figures | `docs/spec/10-insights.md` (§10) |
| **Any UI**: logo, colours, type, accessibility | `docs/spec/11-brand.md` (§11) |
| Kafka topics, event envelope | `docs/spec/12-events.md` (§12) |
| Performance and reliability targets | `docs/spec/13-targets.md` (§13) |
| Docker Compose, AWS, hosting cost | `docs/spec/14-deployment.md` (§14) |
| Demo story, architecture write-up | `docs/spec/15-demo.md` (§15) |
| Delivery phases and their "done when" checks (§16) | `PLAN.md` |

---

## 0. Decisions log

| # | Date | Decision |
|---|---|---|
| D1 | 2026-12-14 | Name **Uplifta**, tagline "Empowering lives. Enabling change." |
| D2 | 2026-12-14 | Time budget **1–2 weeks**, phased so a solid demo exists after Phase 2. |
| D3 | 2026-12-14 | **Real provider sandboxes** where one exists; the rail simulator covers the rest and powers chaos tests (§8.4). |
| D4 | 2026-12-14 | **Both Kafka and RabbitMQ** (§4, ADR-0002). |
| D5 | 2026-12-14 | Donor currencies: GBP, USD, EUR, JPY and other majors. Payout countries: Kenya, Uganda, Tanzania, Malawi, Botswana. |
| D6 | 2026-12-14 | **Offline-first field app** with two-way sync (§9.3). |
| D7 | 2026-12-14 | **Docker Compose locally and AWS** (Terraform) (§14). |
| D8 | 2026-12-14 | Purpose: résumé demo and pitch: polished UI, seeded demo story, clear architecture write-up (§15). |
| D9 | 2026-12-14 | **One platform, role-based modules** in the UI; backend split on trust/failure boundaries (§3, ADR-0001). |
| D10 | 2026-12-14 | Logo: the **"U + arrow"** SVGs in `logo/`, the only logo used anywhere (§11). |
| D11 | 2026-12-14 | People who receive cash are **beneficiaries** everywhere: UI, code, DB (`beneficiary_id`), events, docs. |
| D12 | 2026-12-14 | Hosting cost **as close to zero as possible**; AWS is switched on only for short sessions (§14.2). |
| D13 | 2026-12-14 | Error colour `danger` = `#B42318` (§11.2). |
| D14 | 2026-12-14 | **Node.js 24 LTS**, pinned in `.nvmrc` and `engines`. |
| D15 | 2026-12-14 | **npm** (workspaces + Turborepo), not pnpm. Commit `package-lock.json`. |
| D16 | 2026-12-14 | Small **Conventional Commits**, authored by the project owner only, pushed to `git@github.com:kenyansa/uplifta.git` (§18.1). |
| D17 | 2026-12-15 | **PayPal sandbox** is the card gateway instead of Stripe, whose sign-up does not offer Kenya. It covers every donor currency except KES, so **KES gifts use M-Pesa only**. The sandbox business is a UK test account. Stripe or Adyen can be added later behind `PaymentGateway`. |
| D18 | 2026-12-15 | Spec split: always-on rules here, detail in `docs/spec/`. Section numbers never change, so `§` references stay valid. |
| D19 | 2026-12-15 | **The gateway checks users' sign-in tokens and never stores them.** It passes the verified user on to services in a signed, short-lived context (ADR-0006). "BFF" in §3 means one API for the web apps, not server-side sessions; those would be a new decision. |
| D20 | 2026-12-16 | **One `finance_approver` may refund a gift alone**, with a reason. For now; to be revisited. Extended by D23. |
| D21 | 2026-12-16 | **Card fingerprint is our own:** a keyed hash of the card's first digits (BIN), last four and expiry, because PayPal supplies none (§5.4, §6.3). Built in step 1.10. |
| D22 | 2026-12-16 | **A refund or dispute of a gift whose money is already allocated is refused by the ledger** and set aside for a person (`dlq.ledger-svc`). For now; to be revisited. Since D23 only for disputes, and for refunds made in the gateway's dashboard after a payout used the gift. |
| D23 | 2026-12-16 | **Refunds depend on how far the gift has come** (ADR-0007). Not used for payouts: it goes back, taken from its programme under lock first; donors may do it themselves (48 hours while unallocated). Reserved or paid out: donors get a request for review, finance needs `override_disbursed`, a reason and a `coverage_source`. The ledger holds the money before the gateway is asked. |
| D24 | 2026-12-16 | **Donors sign in by an emailed link from our own `signin-svc`** (ADR-0008), because Keycloak has none. It can sign in donors only; staff stay with Keycloak. It keeps donors' sessions as hashes, behind an HttpOnly cookie. |
| D25 | 2026-12-16 | **The local Vault keeps its keys on disk**, not as a dev server, which loses them when it stops and with them all beneficiary data. `infra:up` sets it up and unseals it; the unseal key is in `.env`. |
| D26 | 2026-12-16 | **A payout batch can be `cancelled` until it is funded** (§8.1), or one made by mistake would keep its beneficiaries from being paid in that cycle. **A second approver is needed above $600** (`PAYOUT_SECOND_APPROVER_ABOVE_USD`). |
| D27 | 2026-12-17 | **A failed payment keeps its reservation** while it is tried again or waits for a person. Only once two people agree that it was not paid, and will not be, does the ledger release it (§8.2, ADR-0005). |
| D28 | 2026-12-18 | **Independent agents sign each payout number with their own key** (Ed25519); we hold only the public half. One person proposes an agent, a risk analyst approves it (§9.2 KYB-3). |
| D29 | 2026-12-18 | **Names are compared inside `vault-svc`, which gives back only a score** (§5.5). It is not detokenisation: no service can read more than before. Only `registry-svc` may ask, and each comparison is audited. |
| D30 | 2026-12-18 | **Duplicates are found by place and, across the country, by keyed lookups that only `vault-svc` can make** (§9.2 KYB-5, ADR-0009). This replaces `pg_trgm`, which would need readable names. The registry gets candidates and scores; people decide, and nobody is merged. |
| D31 | 2026-12-21 | **Photos, consent evidence and held records are kept by `vault-svc`**, encrypted in its own Postgres (ADR-0010). Photos are compared there, by a hash that never leaves it. |
| D32 | 2026-12-21 | **Officers may correct their own records on the phone.** Each change names the revision it was made from; one made from an older revision becomes a review task, and neither is lost. |
| D33 | 2026-12-21 | **Staff reveal personal data, and view photos and consent evidence, through gateway routes to `vault-svc` that keep nothing**: no Idempotency-Key, no stored request or answer (ADR-0011). Files: verifiers and risk analysts, with a reason, where they work. |
| D34 | 2026-12-21 | **Registry search is by filters and an exact national ID or phone**, matched by the vault's blind index. Names are never searched and appear only on reveal. |
| D35 | 2026-12-21 | **Target areas are drawn as their H3 cells, without a basemap**: no tiles, nothing sent outside. A map layer (e.g. Google Maps) may come later, as a decision of its own. |
| D36 | 2026-12-21 | **Reconciliation keeps its own copy of both our sides, from events** (ADR-0012): a new version of `payout.transfer_changed` carries every attempt of a payment, with our reference and the rail's id; recon-svc also takes `ledger.entry.posted`. |
| D37 | 2026-12-21 | **A reconciliation adjustment is maker-checker**: a `finance_maker` proposes it with a reason, another person, a `finance_approver`, approves; posted between the rail's float and `general_reserve`. |
| D38 | 2026-12-21 | **Reconciliation cases are taken from a finance queue**; who takes one owns it. Duplicate on rail and amount mismatch are due in 1 working day, the other kinds in 3. |
| D39 | 2026-12-21 | **Statements of sandbox rails are built by payout-svc from what the rails told it** (callbacks and answers), in each rail's statement format: reference, rail's id, amount and time, never the names a rail may send. |
| D40 | 2026-12-21 | **Grievances are kept by `registry-svc`** (ADR-0013), beside the beneficiaries and their holds. `notify-svc` runs the USSD menu and takes SMS, and files them there. |
| D41 | 2026-12-21 | **Allegations against staff are read only by a new role, `integrity_officer`**: nobody else, admins included. Auditors see only that one exists. |
| D42 | 2026-12-21 | **A grievance about a payment freezes the beneficiary's payouts when it is filed** ("not received", "paid to someone else", "someone took my money"), until a person reviews it. Other kinds freeze only if staff decide. |
| D43 | 2026-12-21 | **Anyone may file by USSD or SMS.** A number the registry knows, by the vault's blind index, is linked to its beneficiary and may see their status and last payment; an unknown one may still file, linked to nobody, and sees nothing. |
| D44 | 2026-12-22 | **Insights' money figures come from the ledger's lines** (`ledger.entry.posted`, ADR-0014), so dashboards match the ledger; counts, the funnel and times come from domain events. A donor sees what each programme received of their own gifts, never a beneficiary. |
| D45 | 2026-12-22 | **Risk and recon publish events for Insights**: `risk.case_changed` on `risk.decisions`, `recon.case_changed` and `recon.run_completed` on `recon.exceptions`. Ids, kinds, statuses and counts only. |
| D46 | 2026-12-22 | **Public figures resting on fewer than 10 beneficiaries are hidden**, and so is any figure from which a hidden one could be worked out. Public figures are per country and in all, never finer. |
| D47 | 2026-12-22 | **Staff dashboards are a new Admin module, Insights**, open to every staff role within their scopes: figures only, no personal data. |
| D48 | 2026-12-22 | **Alerts are Prometheus rules, unit-tested with `promtool` in CI** (§13.1). Locally, Alertmanager emails them to Mailpit; nothing leaves the machine. |
| D49 | 2026-12-22 | **The chaos suite runs its own Prometheus with the same rules and dashboards**: it asserts that every dashboard panel had data, that the expected alerts fired and that the money alerts did not. |
| D50 | 2026-12-22 | **Alerts cover money and operations** (§13.1): books, audit chain and nightly checks; a payment paid twice; rails failing, payments stuck, dead letters, backlogs, restarts, errors, latency against §13, and reconciliation. |
| D51 | 2026-12-25 | **On AWS, HTTPS ends at CloudFront, which reaches the demo's instance from inside its network** (a VPC origin, ADR-0015), instead of Caddy with a certificate: we have no domain. Caddy only passes requests on. If AWS refuses it at the first apply, the fallback is to buy a domain. |
| D52 | 2026-12-26 | **Each service signs in to Kafka and RabbitMQ and writes only its own topics** (ADR-0016), locally and on AWS, by one table in `packages/contracts`. `audit.events` has nine writers, so one could still write in another's name; left open for now. |
| D53 | 2026-12-26 | **Postgres keeps the time of a payout's retries, not RabbitMQ** (ADR-0017): its delayed-message plugin is no longer maintained and Amazon MQ does not offer it. RabbitMQ gets a command only when it is due, and is the official image. |

---

## Safety rules (always apply; full detail in §5 and §8)

A bug here is a family that does not get paid, gets paid twice, or gets paid to a fraudster. When beneficiary experience and operational convenience conflict, **the beneficiary wins**.

- **Money:** `BIGINT` minor units + ISO 4217 code, never floats. Respect each currency's digits (JPY and UGX have 0). All amount arithmetic goes through `packages/money`. Every FX conversion records its `rate_id`.
- **Ledger and audit are append-only.** Corrections are reversing entries. Per currency, debits = credits, enforced in the database.
- **Idempotency:** mutating public endpoints require an `Idempotency-Key`; consumers use the inbox table; provider calls carry our own reference; database uniqueness backs the business rules (one payout per beneficiary per cycle).
- **Concurrency:** every state change that emits an event uses the transactional outbox. Funds checks run under lock. State transitions use `UPDATE … WHERE status = :expected`.
- **Unknown outcome (§8.3):** a rail timeout is **not** a failure. Never retry a payout before querying its status with our original reference. Only a definite "failed / not found" allows a retry; still unknown after the window → `MANUAL_REVIEW`.
- **Separation of duties:** enroller ≠ verifier; batch maker ≠ approver; two approvers above the threshold; admins cannot approve payments; staff can never set a payout number directly.
- **PII:** tokenised by `vault-svc`; other services hold tokens only. Never in logs or events. Every detokenisation is audited. Card data never touches Uplifta.
- **Failure:** risk checks fail closed for payouts. Kill switches stop new dispatches at once; in-flight sagas finish.
- **Secrets:** none in the repo. Sandbox keys only, from the environment.

---

## 3. Backend architecture

A small set of services, split only where a **trust or failure boundary** justifies it (ADR-0001). One monorepo, one `docker compose up`.

| Service | Product module | Why it is separate |
|---|---|---|
| `api-gateway` | — | Single public entry: authN, rate limits, request IDs, idempotency-key enforcement, BFF for the web apps. |
| `donation-svc` | Connect | Talks to card gateways. Keeps the PCI-adjacent surface small and isolated. |
| `ledger-svc` | Pay / Trace | The money truth. Smallest surface, strictest DB permissions, append-only. Nothing else writes ledger tables. |
| `risk-svc` | Verify | Rules change often; failure must **fail closed** without taking down donations or the ledger. |
| `payout-svc` | Pay | Talks to slow, flaky telco APIs. Its retries and backlogs must not hurt ingress. Runs the saga. |
| `registry-svc` | Registry / Verify / Programmes / Field sync | Holds beneficiary records. Own DB and keys. Enrollment, sync, verification, dedup, eligibility. |
| `vault-svc` | — | Tokenisation and encryption of PII. Only holder of data-encryption keys. |
| `recon-svc` | Pay | Batch jobs: statement ingest, matching, exception cases. |
| `audit-svc` | Trace | Consumes every event; writes and verifies the hash-chained log. |
| `notify-svc` | Beneficiary | SMS, USSD sessions (Africa's Talking sandbox), donor emails. |
| `signin-svc` | Connect | Signs donors in by emailed link (D24). Its key can make a donor, never staff. |
| `insights-svc` | Insights | Read models built from events for dashboards. No writes to other services' data. |
| `rail-simulator` | — | Imitates mobile-money and bank APIs for rails with no public sandbox, and for chaos tests. |

**Not split** (modules inside a service): FX rates (ledger), programme configuration (registry), eligibility rules (registry).

**Rule:** each service owns its own Postgres database (locally: one Postgres instance, separate databases and DB roles). **No cross-service joins or reads.** Sync HTTP for queries, events for state changes.

---

## 4. Technology stack

| Concern | Choice |
|---|---|
| Language | TypeScript everywhere (strict). Node.js 24 LTS (D14). |
| Backend framework | Fastify + Zod (typed, schema-first contracts). |
| Database | PostgreSQL 16. Migrations with node-pg-migrate or Drizzle. Raw SQL allowed (and expected) in the ledger. |
| Event backbone | **Kafka** (Redpanda locally), the replayable log of *what happened*: domain events, outbox relay, audit stream, read-model rebuilds. |
| Work queues | **RabbitMQ**, the queue of *what must be done next*: payout commands, one queue per rail, per-rail rate limits, dead-letter queues. The time of a retry is kept in Postgres (D53). |
| Cache / locks / rate limits | Redis. |
| Frontend | React 19 + Vite + TypeScript + **Tailwind CSS** (brand tokens in §11); TanStack Query; React Router. |
| Offline field app | React PWA, IndexedDB (Dexie), service worker, background sync. |
| Charts | Recharts (or visx) styled with brand tokens. |
| Observability | OpenTelemetry → Tempo (traces), Prometheus (metrics), pino JSON logs → Loki; Grafana dashboards. |
| Keys / secrets | Local: HashiCorp Vault, keeping its keys on disk (D25). AWS: KMS + Secrets Manager. |
| Tests | Vitest, Supertest, Testcontainers (real Postgres/Kafka/RabbitMQ), fast-check (property tests), Playwright (UI). |
| Monorepo | npm workspaces + Turborepo. |
| IaC | Terraform. |

---

## 17. Repository layout

```
uplifta/
  apps/
    connect-web/  admin-web/  field-app/
  services/
    api-gateway/  donation-svc/  ledger-svc/  risk-svc/  payout-svc/  registry-svc/
    vault-svc/  recon-svc/  audit-svc/  notify-svc/  insights-svc/  signin-svc/
    rail-simulator/
  packages/
    money/  contracts/  db/  outbox/  inbox/  idempotency/  logger/  service/  auth/  ui/  rails/
    test-utils/
  infra/
    docker-compose.yml  aws/  grafana/  kafka/  rabbitmq/  postgres/  keycloak/
  logo/
  docs/
    spec/  adr/  runbooks/  threat-model.md  architecture.md  demo-script.md
  CLAUDE.md  PLAN.md
```

---

## 18. Working agreement for Claude

- **Before each task, read its step in `PLAN.md` and the spec files that step lists.** Do one step at a time, then stop and report.
- **Money code is test-first**, with property-based tests (fast-check) for `packages/money` and ledger balancing.
- **Test only what you touched** (this machine has 4 cores; the full suite saturates them and causes unrelated time-outs):
  - **During a step:** `npx vitest run services/<name>` or `npx vitest run packages/<name>` for what was built or changed, plus `npm run typecheck` and `npm run lint` for the touched workspaces. Never the full `npm test`.
  - **At the end of a phase, or when the owner asks:** `npm run infra:down` first, then the full `npm test` once. It takes one project at a time.
- Every mutating endpoint: Zod schema, idempotency, authZ check, audit event, tests.
- Every consumer: inbox dedup, retry policy, DLQ, tests with duplicate and out-of-order messages.
- Every rail adapter: contract tests against the simulator; sandbox tests behind a flag.
- UI uses the brand tokens in §11 only; no ad-hoc colours.
- **Never:** floats for money; cross-service DB reads; PII in logs or events; `UPDATE`/`DELETE` on ledger or audit tables; real or production keys in code; disabling a separation-of-duties check "for now".
- Architecture changes → ADR in `docs/adr/`, and ask first.
- Commands (fill in as the repo takes shape): `npm run dev`, `npm run new:service -- <name>`, `npm test`, `npm run test:chaos`, `npm run lint`, `npm run seed:demo`.
- Package manager is **npm** only (D15). Never add `pnpm-lock.yaml` or `yarn.lock`.
- Keep this file short: new detail goes in `docs/spec/`, linked by path. Never `@`-import those files here; imports load in every session.

### 18.1 Commits and pushing (D16)

- **Remote:** `origin` = `git@github.com:kenyansa/uplifta.git`. Default branch `main`.
- **Author:** the project owner's own git identity (`git config user.name` / `user.email`). Never change it, never commit as anyone else, and add **no** `Co-Authored-By` or "Generated with" trailers.
- **When:** commit after every meaningful, working piece of progress, so history reads as a story. A `PLAN.md` step is usually several commits (e.g. schema, then API, then tests), never one giant commit. Each commit leaves the repo building and its tests passing.
- **Never commit:** `.env` files, keys, tokens, sandbox credentials, `node_modules`, build output, or anything with PII.
- **Push:** after each commit or small group of commits, `git push origin main`. Never force-push `main`. If a push is rejected, stop and report; do not rewrite history.
- **Format:** [Conventional Commits 1.0](https://www.conventionalcommits.org/), `<type>(<scope>): <summary>`, e.g. `fix(payout): query rail status before retrying unknown transfers`.
  - **Types:** `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `build`, `ci`, `chore`, `style`, `revert`.
  - **Scopes:** the package, service or app name (`money`, `ledger`, `payout`, `gateway`, `connect-web`, `admin-web`, `field-app`, `infra`, `ui`, `logo`, `repo`), or `spec` / `plan` for CLAUDE.md and `docs/spec/` / PLAN.md.
  - **Summary:** imperative mood, lower case, no full stop, at most 72 characters ("add", not "added" or "adds").
  - **Body:** required for anything beyond a trivial change, wrapped at 72 columns; explains the *why* (e.g. the money-safety rule it enforces), not a list of files.
  - **Footer:** `BREAKING CHANGE: ...` where needed, and the plan step, e.g. `Refs: PLAN 1.1`.

---

## 19. Out of scope

Real money movement; production HSM; real biometric matching; per-country tax receipts; GL export; multi-region; native mobile apps; satellite poverty-mapping models (eligibility accepts a precomputed score instead).

---

## 20. Open questions

New questions go here; answers move to the decisions log (§0).

None open.
