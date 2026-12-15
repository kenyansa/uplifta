# UPLIFTA — Direct Cash Transfer Platform

> **Empowering lives. Enabling change.**
> Technology that connects resources to the people who need them most.
> HUMANITY · TRANSPARENCY · IMPACT

This file is the **requirements spec and working agreement** for building Uplifta. It is the source of truth that `PLAN.md` is derived from. If code and this file disagree, stop and ask. Do not quietly change the spec.

Uplifta is a **demo and portfolio platform** modelled on how a direct-cash charity (GiveDirectly-style) operates: donors anywhere give in their own currency, and verified families in East and Southern Africa receive cash on mobile money or bank. It runs **only against provider sandboxes and simulators**. It never moves real money, never uses real beneficiary data, and is not affiliated with any real organisation. It must be good enough to show on a résumé and to pitch to a direct-cash organisation, so quality of engineering *and* of presentation both matter.

---

## 0. Decisions log

| # | Date | Decision |
|---|---|---|
| D1 | 2026-12-14 | Name **Uplifta**, tagline "Empowering lives. Enabling change." |
| D2 | 2026-12-14 | Time budget **1–2 weeks**. Work is phased so a solid demo exists after Phase 2 (§16). |
| D3 | 2026-12-14 | **Real provider sandboxes** where a public sandbox exists; the rail simulator covers the rest and powers chaos tests (§8.4). |
| D4 | 2026-12-14 | Use **both Kafka and RabbitMQ** (§4). |
| D5 | 2026-12-14 | Donor currencies: GBP, USD, EUR, JPY and other majors. Payout countries: **Kenya, Uganda, Tanzania, Malawi, Botswana**. |
| D6 | 2026-12-14 | **Offline-first field app** with two-way sync (§9.3). |
| D7 | 2026-12-14 | Deploy with **Docker Compose locally and AWS** (Terraform) (§14). |
| D8 | 2026-12-14 | Purpose: résumé demo and pitch. Needs a polished UI, a seeded demo story, and a clear architecture write-up (§15). |
| D9 | 2026-12-14 | **One platform, role-based modules** in the UI (per brand guidance); backend still split into services on trust/failure boundaries (§3). |
| D10 | 2026-12-14 | Canonical logo: the **"U + arrow"**, redrawn as SVG in `logo/` (§11.1). These files are the only logo used anywhere; the droplet mark was dropped and deleted. |
| D11 | 2026-12-14 | The people who receive cash are **beneficiaries**, everywhere: UI, code, DB (`beneficiary_id`), events and docs. |
| D12 | 2026-12-14 | Hosting cost: **as close to zero as possible**. The full AWS setup is code that is switched on only for short sessions; nothing runs around the clock (§14.2). |
| D13 | 2026-12-14 | Error colour `danger` = `#B42318`, added because the brand palette has no red (§11.2). |
| D14 | 2026-12-14 | **Node.js 24 LTS** (already installed in WSL) instead of 22. Pinned in `.nvmrc` and `engines`. |
| D15 | 2026-12-14 | **npm** (npm workspaces + Turborepo), not pnpm. Commit `package-lock.json`. |
| D16 | 2026-12-14 | Git: small **Conventional Commits** after every meaningful piece of progress, authored by the project owner only, pushed to `git@github.com:kenyansa/uplifta.git` (§18.1). |
| D17 | 2026-12-15 | **PayPal sandbox** is the card gateway instead of Stripe, whose sign-up does not offer Kenya. It covers every donor currency except KES, so **KES gifts use M-Pesa only**. The sandbox business is a UK test account. Stripe or Adyen can be added later behind `PaymentGateway`. |

---

## 1. Why this system is consequential

A bug here is not a broken page. It is a family that does not get paid, gets paid twice, or gets paid to a fraudster. Lessons from the domain shape every requirement below:

- **Fraud follows reduced verification.** In real programs, cutting in-person beneficiary contact (DRC, Malawi) lined up with higher fraud. A shortcut that let *staff* register SIM cards for beneficiaries enabled a large insider fraud. → Separation of duties, independent verification and audit trails are not optional.
- **The target fraud-loss rate is < 0.5% of disbursed value.** Uplifta must be able to *measure* this, not just claim it.
- **Scale jumps ~10x** (hundreds of millions → billions of dollars a year). No "spreadsheet as database": one ledger, one registry, a standard program design.
- **Disaster response target: cash in hand within 5 days of a crisis.** A new program is configuration, not a code change.
- **Beneficiaries first.** When beneficiary experience and operational convenience conflict, the beneficiary wins: clear SMS in their language, no fees deducted from the transfer, a working grievance channel.
- **Census before payment.** A pre-program census stops outsiders moving in to qualify.
- **Governments can suspend programs.** A program must pause instantly and resume cleanly, with nothing stuck half-sent.

---

## 2. Product architecture

**Uplifta** is the parent brand and one platform. Experiences are role-based modules, not separate products.

| Experience / module | Who | What | Built as |
|---|---|---|---|
| **Uplifta Connect** | Donors, partners | Give, receipts, recurring gifts, impact view | `apps/connect-web` |
| **Uplifta Admin** | Staff | Organisation, programmes, configuration, users, kill switches | module in `apps/admin-web` |
| **Uplifta Programmes** | Programme managers | Programme templates, target areas, cycles, transfer schedules | module in `admin-web` |
| **Beneficiary Registry** | Staff | Census, beneficiary records, dedup review | module in `admin-web` |
| **Uplifta Verify** | Verifiers, risk analysts | Verification queue, back-checks, fraud cases | module in `admin-web` |
| **Uplifta Pay** | Finance | Payout batches, approvals, transfer tracking, reconciliation | module in `admin-web` |
| **Uplifta Insights** | Everyone (by role) | Impact analytics, programme monitoring, financial accountability | module in `admin-web` + public pages in `connect-web` |
| **Uplifta Trace** | Auditors | Immutable audit log, chain verification, ledger explorer | module in `admin-web` |
| **Uplifta Field** | Field officers | Offline-first census, enrollment, consent, sync | `apps/field-app` (PWA) |
| **Uplifta Beneficiary** | Beneficiaries | Status, payment history, grievances | **USSD + SMS first** (most beneficiaries have feature phones), plus a light web view |

Three front-end apps, not ten: `connect-web`, `admin-web`, `field-app`.

### 2.1 The flow of one dollar

1. Donor gives £50 in **Connect** → card captured by PayPal's hosted card fields (we never see the card number) → `donation.succeeded` via webhook.
2. Ledger books it: debit *Gateway Receivable (GBP)*, credit *Unallocated Donations (GBP)*. Fees booked separately.
3. Allocation moves funds to a programme fund (e.g. *Kenya – Siaya 2027*) at a **locked FX rate**. USD is the reporting currency.
4. **Registry** and **Verify** produce a list of verified, eligible, approved beneficiaries for a programme cycle.
5. Finance creates a payout batch in **Pay** → risk screens it → **a second person approves** (maker-checker) → ledger reserves funds.
6. The payout saga sends each transfer to its rail, retries safely, takes the callback, and books *Reserved → Paid*, or releases the reserve.
7. Next morning, reconciliation matches the rail statement to the ledger. Any mismatch opens a case. Everything is visible in **Trace**.

```
 DONORS (cards, wallets, M-Pesa; GBP/USD/EUR/JPY/...)       BENEFICIARIES (M-Pesa, MTN, Airtel, Orange, bank)
        │                                                          ▲
        ▼                                                          │
 ┌──────────────┐   ┌────────────┐   ┌──────────────┐   ┌──────────────────┐
 │ INGRESS      │──▶│  LEDGER    │◀──│ EGRESS       │──▶│ Rail adapters    │
 │ Connect +    │   │ double-    │   │ Uplifta Pay  │   │ sandboxes +      │
 │ PayPal       │   │ entry, FX  │   │ saga         │   │ simulator        │
 └──────────────┘   └────────────┘   └──────────────┘   └──────────────────┘
        │                 ▲                 ▲                    │ callbacks +
        ▼                 │                 │                    ▼ statements
 ┌──────────────┐   ┌────────────┐   ┌──────────────┐   ┌──────────────────┐
 │ RISK / FRAUD │   │ TRACE      │   │ REGISTRY +   │   │ RECONCILIATION   │
 │ donor +      │   │ hash-      │   │ VERIFY (KYB) │   │ 3-way match      │
 │ beneficiary    │   │ chained    │   │              │   │                  │
 └──────────────┘   └────────────┘   └──────────────┘   └──────────────────┘
                                            ▲
                                    Uplifta Field (offline PWA)
```

---

## 3. Backend architecture: services, split on purpose

**Decision:** a small set of services, split only where a **trust or failure boundary** justifies it. One monorepo, one `docker compose up`. The UI stays one platform (D9); this is about the backend.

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
| `insights-svc` | Insights | Read models built from events for dashboards. No writes to other services' data. |
| `rail-simulator` | — | Imitates mobile-money and bank APIs for rails with no public sandbox, and for chaos tests. |

**Not split** (modules inside a service): FX rates (ledger), programme configuration (registry), eligibility rules (registry).

**Why not a monolith:** faster to build, but the domain's real risks are *blast radius* (a telco outage must not block donations) and *least privilege* (the service that calls M-Pesa must not be able to read national IDs in bulk). We split on those and nothing else.

**Rule:** each service owns its own Postgres database (locally: one Postgres instance, separate databases and DB roles). **No cross-service joins or reads.** Sync HTTP for queries, events for state changes.

---

## 4. Technology stack

| Concern | Choice |
|---|---|
| Language | TypeScript everywhere (strict). Node.js 24 LTS (D14). |
| Backend framework | Fastify + Zod (typed, schema-first contracts). |
| Database | PostgreSQL 16. Migrations with node-pg-migrate or Drizzle. Raw SQL allowed (and expected) in the ledger. |
| Event backbone | **Kafka** (Redpanda locally): domain events, outbox relay, audit stream, read-model rebuilds, replay. |
| Work queues | **RabbitMQ**: payout commands, one queue per rail, per-rail rate limits, delayed retries, dead-letter queues. |
| Cache / locks / rate limits | Redis. |
| Frontend | React 19 + Vite + TypeScript + **Tailwind CSS** (brand tokens in §11); TanStack Query; React Router. |
| Offline field app | React PWA, IndexedDB (Dexie), service worker, background sync. |
| Charts | Recharts (or visx) styled with brand tokens. |
| Observability | OpenTelemetry → Tempo (traces), Prometheus (metrics), pino JSON logs → Loki; Grafana dashboards. |
| Keys / secrets | Local: HashiCorp Vault dev server. AWS: KMS + Secrets Manager. |
| Tests | Vitest, Supertest, Testcontainers (real Postgres/Kafka/RabbitMQ), fast-check (property tests), Playwright (UI). |
| Monorepo | npm workspaces + Turborepo. |
| IaC | Terraform. |

**Kafka vs RabbitMQ:** Kafka is the durable, replayable log of *what happened* (events). RabbitMQ is the task queue for *what must be done next* (commands), where per-message delays, priorities, per-queue throttling and DLQs are simpler.

---

## 5. Cross-cutting requirements (non-negotiable)

### 5.1 Money

- Store money as **`BIGINT` minor units** + ISO 4217 code. **Never floats.** `NUMERIC` only in reporting views.
- Respect each currency's minor unit. Supported now:

| Side | Currencies (minor-unit digits) |
|---|---|
| Donor (ingress) | USD 2, GBP 2, EUR 2, **JPY 0**, CAD 2, AUD 2, CHF 2, KES 2 (M-Pesa donors) |
| Beneficiary (egress) | KES 2, **UGX 0**, TZS 2, MWK 2, BWP 2 |

  Reject amounts with more decimals than the currency allows. In practice, payout amounts are whole local units even where the currency has minor units.
- FX rates are snapshotted with a `rate_id`; every conversion records it. Rates are stored as scaled integers or integer ratios, never JS numbers with fractions.
- Round once, at the final step, half-up; book the difference to an *FX Rounding* account.
- `packages/money` is the only place amount arithmetic happens.

### 5.2 Idempotency

- Every mutating public endpoint requires an `Idempotency-Key`. Gateway stores `(key, principal, request_hash) → status, response`. Same key + same body → same response. Same key + different body → `422`.
- Every outbound provider call carries **our** reference (e.g. Daraja `OriginatorConversationID`, MTN `X-Reference-Id` = our attempt ID).
- Every consumer is idempotent: an **inbox table** keyed by event ID, processed and recorded in one transaction.
- Every webhook/callback is verified (signature, or source plus status query where the rail has no signatures) and deduplicated by provider transaction ID.
- DB uniqueness enforces business rules: one payout per `(beneficiary_id, programme_cycle_id)`; one ledger posting per `(source_type, source_id, posting_kind)`.

### 5.3 Concurrency

- **Transactional outbox** for every state change that emits an event.
- Funds checks use row locks (`SELECT … FOR UPDATE`) or serialisable transactions with retry. Reservation is atomic.
- Optimistic locking (`version`) on human-edited aggregates (beneficiaries, batches, programmes).
- Workers share work with `FOR UPDATE SKIP LOCKED`.
- Per-rail concurrency and rate limits (token bucket in Redis).
- State transitions enforced with `UPDATE … WHERE status = :expected`.

### 5.4 Security

- **AuthN:** donors by email magic link or OIDC; staff by OIDC with MFA required (Cognito on AWS, Keycloak locally). Service-to-service: short-lived signed JWTs.
- **AuthZ:** RBAC + attribute checks (country, programme). Roles: `donor`, `field_officer`, `verifier`, `programme_manager`, `finance_maker`, `finance_approver`, `risk_analyst`, `auditor` (read-only), `admin`.
- **Separation of duties** (enforced in code, covered by tests):
  - Whoever enrolls a beneficiary cannot verify them.
  - Whoever creates a payout batch cannot approve it.
  - No staff role can set or change a beneficiary's payout number directly; changes need independent verification and a cooling-off period.
  - Batches above a configured value need **two** approvers.
  - Admins cannot approve payments.
- OWASP ASVS L2 as the checklist. CSP, secure cookies, CSRF protection, validation at every boundary. Threat model in `docs/threat-model.md`.
- Rate limits per IP, principal and card fingerprint.
- No secrets in the repo. Sandbox keys only, from the environment.

### 5.5 Tokenisation and data protection

- **Card data never touches Uplifta.** PayPal hosted card fields; we keep only the token, brand, last 4 and fingerprint.
- **Beneficiary PII is tokenised by `vault-svc`:**
  - Phone, national ID, full name, date of birth, GPS point, photos → encrypted (AES-256-GCM, envelope encryption with per-record data keys wrapped by a master key in Vault/KMS).
  - Other services hold only tokens (`tok_phone_…`).
  - A **keyed HMAC blind index** of normalised values supports dedup lookups without decrypting.
  - **Detokenisation** is allowed for exactly: `payout-svc` at dispatch (phone/account only), `notify-svc` at send time (phone only), and a staff user with a recorded reason. Every detokenisation is audited.
- Data minimisation, per-field retention periods, and a purge job.
- Logs and events never contain PII or secrets; a redaction layer is tested.

### 5.6 Audit trail and logging (Uplifta Trace)

- Every state change → `audit_events` (who, what, when, before/after hashes, reason, trace ID).
  - Append-only: DB role has `INSERT`/`SELECT` only; a trigger rejects `UPDATE`/`DELETE`.
  - **Hash-chained:** `hash = SHA-256(prev_hash || canonical_json(row))`. A verifier walks the chain and reports the first break.
  - The chain head is anchored daily (on AWS: S3 with Object Lock in compliance mode).
- The ledger is append-only too. Corrections are reversing entries.
- **Distributed logging:** a `trace_id` from the gateway travels in HTTP headers and Kafka/RabbitMQ headers. Structured JSON logs with `service`, `trace_id`, `span_id`, `principal_id` (never PII).

### 5.7 Reliability

- Fail closed on risk for payouts. Donations below a threshold may proceed with post-hoc screening.
- Retries with exponential backoff and jitter. **Never retry a payout with an unknown outcome** without first querying its status (§8.3).
- Kill switches per programme, per country and per rail. Pausing stops new dispatches immediately; in-flight sagas finish.
- Graceful shutdown drains workers.

---

## 6. Ingress pipeline — Uplifta Connect

### 6.1 Requirements

- **ING-1** One-off and monthly recurring gifts.
- **ING-2** Donor currencies per §5.1; amount shown and charged in the donor's currency.
- **ING-3** Methods: Visa, Mastercard, Amex, Apple Pay / Google Pay via **PayPal (sandbox)**; SEPA Debit and Bacs as stretch (would need a second gateway); **M-Pesa STK push (Daraja C2B sandbox)** for Kenyan donors, the only method for KES (D17).
- **ING-4** Unrestricted gifts or gifts restricted to a country or programme (e.g. "Malawi", "Emergency response").
- **ING-5** Email receipt with a stable receipt number.
- **ING-6** Donor dashboard: history, receipts, manage recurring gifts, and an impact view (aggregate, anonymised).
- **ING-7** Refunds and disputes: ledger reversal, donor notified, risk signal raised.
- **ING-8** Double clicks, network retries and webhook replays never double-charge or double-book.

### 6.2 Gateway integration

- `PaymentGateway` interface: `createIntent`, `confirm`, `refund`, `parseWebhook`, `fetchStatus`.
- Adapters: PayPal first; Daraja C2B second (proves the abstraction across a card gateway and mobile money).
- Donation states: `created → requires_action → processing → succeeded | failed | canceled`; then `refunded | disputed`.
- The webhook decides success, never the browser redirect.

### 6.3 Donor-side risk

- Card-testing defence: velocity per IP / fingerprint / email; many small declines → block.
- Unusual amount for a new donor → 3-D Secure / manual review.
- Sanctions screening of large donors against a mock list.

---

## 7. Ledger

- **LED-1** Double-entry: ≥ 2 lines per journal entry; **per currency, debits = credits**, enforced by a deferred constraint trigger, not only app code.
- **LED-2** Accounts include `gateway_receivable:{ccy}`, `bank_cash:{ccy}`, `unallocated_donations:{ccy}`, `programme_fund:{programme}`, `payout_reserved:{programme}`, `rail_float:{rail}:{ccy}`, `processing_fees:{ccy}`, `fx_clearing`, `fx_gain_loss`, `fx_rounding`.
- **LED-3** Balances derive from entries; a cached `account_balances` row is updated in the same transaction and checked nightly against the full sum.
- **LED-4** FX conversions are paired entries through `fx_clearing`, with the rate ID.
- **LED-5** Reservation: batch funding moves `programme_fund → payout_reserved`; success moves `payout_reserved → rail_float`; failure releases.
- **LED-6** Fund and float accounts never go below zero (checked under lock).
- **LED-7** Reports: trial balance, programme fund statement, donated vs. delivered per programme, cost per dollar delivered.

---

## 8. Egress pipeline — Uplifta Pay

### 8.1 Requirements

- **EGR-1** Create a **payout batch** from a programme cycle: beneficiaries × amount in local currency.
- **EGR-2** Batch lifecycle: `draft → risk_screened → approved (maker-checker) → funded → dispatching → completed | partially_failed`.
- **EGR-3** Rails per country (§8.4).
- **EGR-4** One active payout instrument per beneficiary; changes need re-verification (§9).
- **EGR-5** Name check: where the rail supports account-holder lookup, compare it to the registry name; below threshold → hold for review.
- **EGR-6** SMS to the beneficiary on success, in their language, with amount and the grievance number.
- **EGR-7** A **100,000-transfer** batch against the simulator completes within the configured rail limits, with no duplicates.
- **EGR-8** Emergency mode: a programme from a template goes from approved list to dispatch the same day.

### 8.2 The payout saga (per transfer)

Orchestrated by `payout-svc`; state persisted.

```
PENDING ─▶ FUNDS_RESERVED ─▶ RISK_CLEARED ─▶ SUBMITTED ─▶ ACCEPTED_BY_RAIL ─▶ CONFIRMED ─▶ BOOKED
                                                  │                 │
                                                  └──▶ UNKNOWN ─▶ status query ─▶ CONFIRMED | FAILED
                                                                                     │
                                           FAILED ─▶ RESERVE_RELEASED ─▶ new attempt | MANUAL_REVIEW
```

- Compensation for a failed transfer = release the reservation. A **confirmed** transfer is never reversed automatically; reversals are manual, approved and audited.
- Every attempt is a row in `transfer_attempts`.

### 8.3 The "unknown outcome" rule

A telco timeout is **not** a failure. On timeout or a missing callback after N minutes, the transfer becomes `UNKNOWN` and the saga queries the rail's status endpoint with our original reference. Only a definite "failed / not found" allows a retry. Still unknown after the window → `MANUAL_REVIEW`. **This is the main rule against double payment.**

### 8.4 Rails and sandboxes

`PayoutRail` interface: `submit`, `queryStatus`, `parseCallback`, `lookupAccountName?`, `parseStatement`, `limits()`. One RabbitMQ queue, rate limit, retry policy and DLQ per rail.

| Country | Currency | Rails | Integration |
|---|---|---|---|
| Kenya | KES | M-Pesa (Safaricom) B2C | **Daraja sandbox** |
| | | Airtel Money | **Airtel Africa developer sandbox** |
| | | Bank (PesaLink-style) | Simulator |
| Uganda | UGX | MTN Mobile Money (Disbursements) | **MTN MoMo developer sandbox** |
| | | Airtel Money | **Airtel Africa sandbox** |
| Tanzania | TZS | Vodacom M-Pesa | **Vodacom M-Pesa Open API sandbox** |
| | | Airtel Money | **Airtel Africa sandbox** |
| Malawi | MWK | Airtel Money | **Airtel Africa sandbox** |
| | | TNM Mpamba | Simulator |
| Botswana | BWP | Orange Money | Simulator |
| | | Bank transfer | Simulator |

- **Phase 0 task:** confirm each sandbox's sign-up, approval time, country coverage and callback requirements (public HTTPS URL; use a tunnel locally). Any sandbox that is not available in time falls back to the simulator without changing other code.
- **The simulator is first-class.** It imitates each rail's API shape and adds configurable latency, timeouts after acceptance, duplicate callbacks, out-of-order callbacks, insufficient float and name mismatches. Chaos tests run against it.

### 8.5 Reconciliation

- Daily statement ingest per rail (file drop or API) → `rail_statement_lines`. Sandboxes that have no statements get statements generated by the simulator from their callbacks.
- **3-way match:** ledger ↔ our transfer records ↔ rail statement.
- Exceptions: missing on rail, missing in ledger, amount mismatch, duplicate on rail, status mismatch. Each opens a **case** with owner, SLA and an audited resolution.
- Report: match rate, open exceptions by age, value at risk.

---

## 9. Data & verification pipeline — Know Your Beneficiary (Registry, Verify, Field)

### 9.1 Beneficiary lifecycle

```
CENSUSED ─▶ ENROLLED ─▶ VERIFIED ─▶ ELIGIBLE ─▶ APPROVED ─▶ ACTIVE ─▶ GRADUATED
     └───────── REJECTED / ON_HOLD / FLAGGED / WITHDRAWN (from any pre-active or active state) ─────────
```

### 9.2 Requirements

- **KYB-1 Census:** a programme defines target areas (villages / H3 cells). Households are censused before the programme is announced. Anyone not in the census needs extra review.
- **KYB-2 Consent:** informed consent (signature or audio, plus language) before collecting data.
- **KYB-3 Payout instrument:** beneficiaries register their SIM / wallet **with an independent agent**; the agent ID is recorded. Staff cannot type in a payout number.
- **KYB-4 Verification** (by a different person than the enroller):
  - ID check against a mock national ID registry per country.
  - Wallet **name match** (rail account name vs. ID name, fuzzy) where the rail supports lookup.
  - **Back-check calls** by an independent team on a random sample plus all flagged records.
- **KYB-5 Deduplication:**
  - Exact: blind-index match on national ID and phone.
  - Fuzzy: Jaro-Winkler / Levenshtein on normalised names (handles name order and spelling variants), date-of-birth window, same or neighbouring **H3 cell** (res ~9).
  - `pg_trgm` for candidates, a scoring function for decisions: high → auto-flag; middle → human review.
  - One phone or one agent linked to unusually many beneficiaries → flag.
- **KYB-6 Eligibility:** versioned, data-driven rules per programme (e.g. "in census", "in target area", or universal-in-village). Decisions store which rules passed and the rule-set version.
- **KYB-7 Grievances:** beneficiaries raise issues by USSD, SMS or hotline (Africa's Talking sandbox). A grievance can freeze payouts pending review. Allegations against staff go to a restricted queue.

### 9.3 Uplifta Field — offline-first sync

- Works for days without connectivity: assignments, census, enrollment, consent, photos, all in IndexedDB.
- **Two-way sync** when online:
  - **Up:** each record has a client UUID (idempotent upload), is signed with the device key, and carries `(device_id, seq)`. Uploads are batched and resumable; photos upload separately in chunks.
  - **Down:** assignments, programme config, form definitions, and status updates for records the officer created (e.g. "verified", "needs correction"), fetched by a per-device cursor.
- Conflicts are never silently overwritten; they become review tasks. Server-only fields (status, verification) always win.
- Device lost → revoke its key; its unsynced records are quarantined on arrival.
- Local data is encrypted at rest (WebCrypto key unlocked by officer PIN), and wiped after N failed PIN attempts.
- Sync status always visible: pending count, last sync, errors.

### 9.4 Fraud and insider-risk signals (risk-svc)

- Officer-level: unusually many enrollments, identical GPS points, enrollments at odd hours, reused photos (perceptual hash), shared phones/agents.
- Payout-level: payout number changed shortly before a payment, SIM-swap signal (mocked), low name-match score, beneficiary outside programme area.
- Output: score + reasons, thresholds per programme. Confirmed fraud feeds the **fraud-loss-rate** metric (confirmed fraud value ÷ disbursed value).

---

## 10. Uplifta Insights

- Public (Connect): total raised, total delivered, beneficiaries reached, countries, average time from approval to cash, fraud-loss rate. Aggregated and anonymised; small counts suppressed.
- Donor: where their restricted gifts went (programme level, never individuals).
- Staff: programme funnel (censused → enrolled → verified → paid), payout success rate by rail, time-to-cash, recon match rate, open fraud cases, cost per dollar delivered.
- Built from Kafka events into read models in `insights-svc`; can be rebuilt by replay.

---

## 11. Brand and UI

The logo lives in [`logo/`](logo/) at the repository root:

| File | Use |
|---|---|
| [`logo/uplifta-logo-full.svg`](logo/uplifta-logo-full.svg) | **Primary logo:** symbol + divider + "Uplifta" + tagline. Headers, landing pages, sign-in screens, docs, README. |
| [`logo/uplifta-logo.svg`](logo/uplifta-logo.svg) | **Symbol only:** favicons, app icons, PWA icons, compact navigation, loading screens. |

The colours, type and rules in this section replace the original brand board, which is no longer in the repository.

Rules for the logo:
- Use these files as they are. Do not redraw, recolour, stretch or re-type the logo.
- The wordmark and tagline are outlined shapes (Plus Jakarta Sans ExtraBold / SemiBold), so no font is needed to display them.
- The logo is designed for light backgrounds (ivory, white). It is not for Forest Green or other dark backgrounds; the arrow and divider disappear there. A dark-background version needs to be designed first.
- Keep clear space around the logo of at least the width of one leg of the U.
- `packages/ui` (step 0.9) copies both files into a `<Logo variant="full" | "symbol">` component; apps import the component, never the file path directly.

### 11.1 Identity

| Element | Decision |
|---|---|
| Brand | Uplifta |
| Logo | Custom "U" with a green upward arrow (progress; the U is the platform and the people it serves). Two ribbons: bright lime-green on the left folding over deep green on the right, with rounded inner corners |
| Tagline | Empowering lives. Enabling change. |
| Personality | Trustworthy · Human · Transparent · Innovative · Empowering (dignity, not dependency) |
| Values shown in UI | Human Centred · Transparent · Collaborative · Impact Focused |

Logo variants in use: **Primary** (`uplifta-logo-full.svg`) and **Symbol** (`uplifta-logo.svg`). A compact version (symbol + wordmark, no tagline) and a dark-background version can be added later if a screen needs them.

### 11.2 Colour tokens (Tailwind theme)

| Token | Hex | Use |
|---|---|---|
| `forest` | `#123C35` | Primary brand: navigation, headers, dark panels |
| `lime` | `#D7F36A` | Primary buttons, highlights, progress |
| `ivory` | `#F5F6F0` | App backgrounds |
| `sage` | `#347D69` | Secondary actions, success states, charts |
| `amber` | `#F0A65A` | Attention indicators, selected impact highlights |
| `danger` | `#B42318` | Errors, failed payments and destructive buttons (delete, reject, reverse). Not part of the brand board; added because an app needs an error colour and amber already means "attention" (D13) |

**Contrast rules (WCAG 2.1 AA):** lime is a background, never a text colour on ivory/white; text on lime is `forest`. Lime text is fine on `forest` (9.8:1); sage is not (2.5:1). Never rely on colour alone for status (pair with icon + label).

### 11.3 Typography

- **Plus Jakarta Sans** for everything branded (Connect, marketing, headings).
- **Inter** allowed for dense data screens in Admin.
- **Tabular numerals** (`font-variant-numeric: tabular-nums`) for amounts, counts and tables. Amounts always show currency code.

### 11.4 UI requirements

- Accessible (WCAG 2.1 AA); mobile-first for Connect and Field; i18n-ready (English and Swahili first; Chichewa and Setswana strings stubbed).
- Field app: < 300 KB JS gzipped initial load; works on low-end Android.
- PII masked by default in Admin; "reveal" requires a reason and is audited.
- Shared component library in `packages/ui` (buttons, inputs, money display, status badges, data table).

---

## 12. Events (Kafka topics)

`donation.events`, `ledger.entries`, `allocation.events`, `registry.beneficiary.events`, `field.sync.events`, `payout.batch.events`, `payout.transfer.events`, `risk.decisions`, `recon.exceptions`, `grievance.events`, `audit.events`.

Envelope: `event_id` (UUIDv7), `type`, `version`, `occurred_at`, `producer`, `trace_id`, `aggregate_id`, `aggregate_version`, `payload` (tokens only, no raw PII). Schemas in `packages/contracts` (Zod → JSON Schema), versioned.

---

## 13. Non-functional targets

| Area | Target |
|---|---|
| Donation API p95 | < 300 ms excluding the gateway |
| Ledger posting p95 | < 50 ms |
| Payout throughput (simulator) | ≥ 50 transfers/s per rail, bounded by configured rail limit |
| Double payments | **0** across the chaos suite |
| Ledger imbalance | **0**, checked by a nightly job and in CI |
| Audit chain | Tamper test detects an edited row |
| Recovery | Kill any service mid-batch → restart → batch completes, no duplicates, nothing lost |
| Offline | Field app enrolls 200 households offline and syncs them with no loss or duplicates |

---

## 14. Deployment

### 14.1 Local

`docker compose -f infra/docker-compose.yml up`: Postgres, Redpanda, RabbitMQ, Redis, Vault (dev), Keycloak, Grafana/Loki/Tempo/Prometheus, all services, all apps, rail simulator. A tunnel (e.g. cloudflared) exposes callback URLs for real sandboxes. `npm run seed:demo` loads the demo story (§15).

### 14.2 AWS (Terraform, `infra/aws/`) — near-zero cost (D12)

Managed Kafka, managed RabbitMQ, RDS and NAT gateways bill by the hour whether or not anyone uses them; left running, they would cost hundreds of dollars a month. So AWS has two Terraform profiles.

**Profile `demo` (default, near zero):** the stack that is actually used.

| Need | How | Cost |
|---|---|---|
| Web apps (Connect, Admin, Field) | S3 + CloudFront | Free tier at demo traffic; can stay up permanently |
| Backend, Postgres, Redpanda, RabbitMQ, Redis, Vault, Keycloak | **One EC2 instance running the same Docker Compose stack**, public subnet, locked-down security group, Caddy for HTTPS | Billed only while running; **started for a demo, stopped after** |
| Keys / secrets | SSM Parameter Store (standard tier) and one KMS key | Pennies a month |
| Audit anchor | S3 with Object Lock | Pennies a month |
| Logs | CloudWatch, short retention | Free tier at demo volume |
| CI/CD | GitHub Actions with OIDC to AWS | Free for public repos |

- `npm run aws:up` starts the instance and waits for health checks; `npm run aws:down` stops it. When stopped, the web apps show a friendly "demo is asleep — here is the recording" page.
- No NAT gateway, no load balancer, no Elastic IP left unattached (all billed hourly).
- An **AWS Budgets alert at $5** and $10, set up by Terraform. A scheduled Lambda stops the instance if it has run for more than 4 hours.
- If the AWS account still has free-tier credits, the instance cost may be covered by them; check in Phase 5.

**Profile `production-shape` (written, validated, rarely applied):** shows the design a real organisation would run. Proven with `terraform validate` and `terraform plan`; applied only briefly for a screenshot or recording, then destroyed.

| Need | AWS service |
|---|---|
| Services | ECS Fargate |
| Postgres | RDS PostgreSQL |
| Kafka | MSK Serverless |
| RabbitMQ | Amazon MQ for RabbitMQ |
| Redis | ElastiCache |
| Keys / secrets | KMS, Secrets Manager |
| Auth | Cognito |
| Traces | ADOT collector → X-Ray / CloudWatch |

The architecture write-up (§15) explains both profiles and why the demo uses the cheap one.

---

## 15. The demo (résumé and pitch)

The project is judged in about 10 minutes, so the demo is a requirement, not an afterthought.

- **Seeded story:** a programme "Kenya – Siaya pilot" and "Malawi – Emergency response", ~500 censused households, some duplicates and one planted insider-fraud pattern.
- **Scripted walkthrough** (`docs/demo-script.md`): donor gives £50 → Insights updates → field officer enrolls offline, syncs → dedup catches a duplicate → verifier approves → finance maker/checker approve a batch → payouts go to Daraja / MTN sandboxes and the simulator → one transfer times out and is resolved safely by status query → recon runs → Trace verifies the audit chain and catches a tampered row.
- **Architecture write-up** (`docs/architecture.md`) with diagrams and ADRs for every major decision.
- Short screen recording and README with screenshots.
- Web apps permanently hosted (free); backend woken with `npm run aws:up` for live demos (§14.2).

---

## 16. Delivery phases (detail goes in `PLAN.md`)

Phases run in order. Each one ends when its "done when" check passes, not on a date.

| Phase | Content | Done when |
|---|---|---|
| 0 | Monorepo, Compose, shared packages (money, contracts, outbox/inbox, logger), brand tokens, sandbox sign-ups started | `docker compose up` runs the empty stack; money package tests pass |
| 1 | Ledger, Connect + PayPal, gateway with idempotency, audit chain | A test donation is booked once, balanced, and visible in the audit chain |
| 2 | Payout saga, RabbitMQ rails, simulator, Daraja + MTN sandboxes, Admin batch approval | A batch is approved by two people and paid, with no duplicates under chaos tests |
| — | **Milestone: first demo** | **Give → allocate → approve → pay → trace works end to end** |
| 3 | Registry, Verify, dedup, risk rules, Field PWA with sync | A beneficiary enrolled offline syncs, is deduplicated, verified and paid |
| 4 | Reconciliation, Insights, Airtel + Vodacom adapters, USSD/SMS | Recon matches a day's statements; dashboards show live figures |
| 5 | AWS Terraform, demo seed, docs, recording | `npm run aws:up` serves the demo; the demo script runs start to finish |

If time runs short, cut from the latest phase first, never from the money-safety rules.

---

## 17. Repository layout

```
uplifta/
  apps/
    connect-web/  admin-web/  field-app/
  services/
    api-gateway/  donation-svc/  ledger-svc/  risk-svc/  payout-svc/  registry-svc/
    vault-svc/  recon-svc/  audit-svc/  notify-svc/  insights-svc/  rail-simulator/
  packages/
    money/  contracts/  db/  outbox/  inbox/  idempotency/  logger/  service/  auth/  ui/  rails/
    test-utils/
  infra/
    docker-compose.yml  aws/  grafana/  kafka/  rabbitmq/  postgres/  keycloak/
  logo/
  docs/
    adr/  runbooks/  threat-model.md  architecture.md  demo-script.md
  CLAUDE.md  PLAN.md
```

---

## 18. Working agreement for Claude

- **Read this file and `PLAN.md` before each task.** Do one `PLAN.md` step at a time, then stop and report.
- **Money code is test-first**, with property-based tests (fast-check) for `packages/money` and ledger balancing.
- Every mutating endpoint: Zod schema, idempotency, authZ check, audit event, tests.
- Every consumer: inbox dedup, retry policy, DLQ, tests with duplicate and out-of-order messages.
- Every rail adapter: contract tests against the simulator; sandbox tests behind a flag.
- UI uses the brand tokens in §11 only; no ad-hoc colours.
- **Never:** floats for money; cross-service DB reads; PII in logs or events; `UPDATE`/`DELETE` on ledger or audit tables; real or production keys in code; disabling a separation-of-duties check "for now".
- Architecture changes → ADR in `docs/adr/`, and ask first.
- Commands (fill in as the repo takes shape): `npm run dev`, `npm run new:service -- <name>`, `npm test`, `npm run test:chaos`, `npm run lint`, `npm run seed:demo`.
- Package manager is **npm** only (D15). Never add `pnpm-lock.yaml` or `yarn.lock`.

### 18.1 Commits and pushing (D16)

- **Remote:** `origin` = `git@github.com:kenyansa/uplifta.git`. Default branch `main`.
- **Author:** the project owner's own git identity (`git config user.name` / `user.email`). Never change it, never commit as anyone else, and add **no** `Co-Authored-By` or "Generated with" trailers.
- **When:** commit after every meaningful, working piece of progress, so history reads as a story. A `PLAN.md` step is usually several commits (e.g. schema, then API, then tests), never one giant commit. Each commit leaves the repo building and its tests passing.
- **Never commit:** `.env` files, keys, tokens, sandbox credentials, `node_modules`, build output, or anything with PII.
- **Push:** after each commit or small group of commits, `git push origin main`. Never force-push `main`. If a push is rejected, stop and report; do not rewrite history.
- **Format:** [Conventional Commits 1.0](https://www.conventionalcommits.org/):

  ```
  <type>(<scope>): <summary>

  <body: what changed and why, wrapped at 72 columns>

  <footer: BREAKING CHANGE: ..., Refs: PLAN 1.2>
  ```

  - **Types:** `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `build`, `ci`, `chore`, `style`, `revert`.
  - **Scopes:** the package, service or app name (`money`, `ledger`, `payout`, `gateway`, `connect-web`, `admin-web`, `field-app`, `infra`, `ui`, `logo`, `repo`), or `spec` / `plan` for CLAUDE.md / PLAN.md.
  - **Summary:** imperative mood, lower case, no full stop, at most 72 characters ("add", not "added" or "adds").
  - **Body:** required for anything beyond a trivial change; explains the *why* (e.g. the money-safety rule it enforces), not a list of files.
  - **Footer:** reference the plan step, e.g. `Refs: PLAN 1.1`.
- **Examples:**
  - `feat(ledger): enforce balanced journal entries with deferred trigger`
  - `test(money): add property tests for allocation and fx rounding`
  - `fix(payout): query rail status before retrying unknown transfers`
  - `build(repo): set up npm workspaces and turborepo`
  - `docs(spec): record npm and commit conventions as decisions`

---

## 19. Out of scope

Real money movement; production HSM; real biometric matching; per-country tax receipts; GL export; multi-region; native mobile apps; satellite poverty-mapping models (eligibility accepts a precomputed score instead).

---

## 20. Open questions

New questions go here; answers move to the decisions log (§0).

- **Card fingerprint (§5.4, §5.5, §6.3).** Stripe supplied a fingerprint that identifies a card across donors. Check in step 1.6 whether PayPal does. If not, decide what the card-testing rules use instead.
