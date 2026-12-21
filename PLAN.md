# Uplifta — Build Plan

This plan turns the spec ([CLAUDE.md](CLAUDE.md) and [docs/spec/](docs/spec/)) into ordered, checkable steps. The spec says **what** and **why**; this file says **in what order** and **how we know a step is done**.

## How to use this plan

- Work **one step at a time, in order**. A step is finished only when everything under **Prove** passes. Then tick it, note anything surprising under the step, and stop to report.
- Commit and push as you go, in small Conventional Commits that reference the step (`Refs: PLAN 0.4`), following CLAUDE.md §18.1. Ticking a step in this file is its own `docs(plan)` commit.
- Steps marked **[YOU]** need the project owner (sign-ups, keys, decisions). Claude prepares everything around them and says exactly what is needed.
- If a step reveals that the spec is wrong or incomplete: stop, propose the change, and update CLAUDE.md (decisions log) only after agreement.
- If time runs short, cut from the **latest phase first**. Never cut the money-safety rules (CLAUDE.md §5).
- §-references (e.g. §5.2) point to sections of the spec. CLAUDE.md lists which file holds each one; **Read** names the files a step needs, so read them before starting it.

**Status:** ☐ not started · ◐ in progress · ☑ done
**Next step:** 4.3 (Airtel's sandbox waits for its keys: 0.10 and 4.2)

---

## Phase 0 — Foundations

**Done when:** `docker compose up` runs the empty stack and the money package tests pass.

### ☑ 0.1 Repository scaffold
- **Build:** git repo with `origin` set (done early, see progress log); npm workspaces + Turborepo; `package-lock.json` committed; `tsconfig.base.json` (strict, `noUncheckedIndexedAccess`); ESLint + Prettier; Vitest workspace config; `.editorconfig`, `.gitignore`, `.env.example`; folder skeleton from §17; root scripts `dev`, `build`, `test`, `lint`, `typecheck`.
- **Prove:** `npm install && npm run lint && npm run typecheck && npm test` passes on the empty repo.
- **Notes:** TypeScript pinned to 6.0, not 7.0: typescript-eslint supports only `<6.1`. Vitest refuses to start with zero projects, so a root `repo` project (`scripts/repo.test.ts`) checks npm-only, Node 24 and git-ignored secrets; `scripts/` will also hold `infra:check` (0.3) and `new:service` (0.8). ESLint bans `parseFloat` in TypeScript (money is never a float).

### ☑ 0.2 Architecture decision records
- **Build:** `docs/adr/` with ADR-001 service boundaries (§3), ADR-002 Kafka for events + RabbitMQ for commands (§4), ADR-003 money as integer minor units (§5.1), ADR-004 transactional outbox/inbox (§5.3), ADR-005 unknown-outcome rule (§8.3).
- **Prove:** each ADR has context, decision, consequences and rejected alternatives.
- **Notes:** ADRs are numbered with four digits (`0001-service-boundaries.md` … `0005-unknown-outcome-rule.md`) and indexed in `docs/adr/README.md`. `scripts/adr.test.ts` checks numbering, status, date, the four required sections and the index on every `npm test`. ADR-0005 adds two details beyond §8.3: a rail's "not found" counts as a definite failure only after a minimum age, and a partial unique index allows one live attempt per transfer.

### ☑ 0.3 Local infrastructure
- **Build:** `infra/docker-compose.yml` with Postgres 16 (init script: one database + one role per service), Redpanda + Console, RabbitMQ with management and delayed-message plugin, Redis, Vault (dev), Keycloak (realm import), Mailpit, OpenTelemetry Collector, Prometheus, Loki, Tempo, Grafana. `npm run infra:up` / `infra:down` / `infra:reset`.
- **Prove:** `npm run infra:check` script confirms every container is healthy and each service DB role can reach only its own database.
- **Notes:** 29 checks pass, including from empty volumes via `infra:reset` (~5 min). A deliberate `GRANT CONNECT` leak was caught and named. Needs **8 GB for WSL** (raised from 4 GB in `.wslconfig`): at 4 GB the VM swapped and health checks timed out; the stack uses ~1.6 GB at rest. RabbitMQ held at 4.2 (delayed-message plugin supports 4.2.x only); Tempo held at 2.10. Host ports avoid defaults (Postgres 55432, Grafana 3300, Mailpit 18025; see `infra/README.md`). Vault's health check uses HTTP, because the `vault` CLI took over a minute to start inside the memory limit. Scripts run on Node 24 type stripping, so `erasableSyntaxOnly` is now in the base tsconfig (no enums).

### ☑ 0.4 `packages/money`
- **Build:** currency registry (code, minor-unit digits; all currencies in §5.1); `Money` type over `bigint`; parse from decimal string (rejects too many decimals), format for display; add/subtract (same currency only); `allocate` (split by ratios with no lost minor units); FX convert using an integer-ratio rate with half-up rounding that returns the rounding remainder.
- **Prove:** unit tests plus fast-check property tests: split-then-sum equals the original; convert never uses floats; JPY and UGX reject decimals; mixing currencies throws.
- **Notes:** 164 tests (property tests at 1,000 cases each); planted rounding bugs were caught. Amounts are limited to the BIGINT range, symmetric so negation cannot overflow. All two-amount operations, including `equals`, throw on mixed currencies. `convert` returns its rounding error as an **exact fraction** of a target minor unit, not a bookable amount: one conversion's difference is under half a cent. Whole-unit `fx_rounding` postings come from splitting converted totals, to be settled in 1.8 (open point on ADR-0003 §7's wording). New convention: packages import siblings as `./x.ts` and export a `@uplifta/source` condition (source for typecheck/tests, `dist` at runtime).

### ☑ 0.5 `packages/logger` and telemetry
- **Build:** pino logger with a redaction list (phone, national ID, names, card data, tokens, secrets); OpenTelemetry SDK setup; helpers to put and read `trace_id` in HTTP headers, Kafka headers and AMQP headers.
- **Prove:** test that a log call containing a phone number or national ID prints it redacted; a trace started in one process continues in another via each header type.
- **Notes:** 104 tests; planted bugs (no key redaction, no text scrubbing, no injection) were caught. Redaction is by key at any depth plus by pattern in all text; plain 8–9 digit IDs (KE/MW/BW) are caught by key only, so services log vault tokens (`phone_token`), never raw values. Cross-process proof: a real HTTP request to a second Node process, and real consumer header shapes (Buffers) for Kafka/AMQP; live-broker tests come in 0.7. A span sent via the real collector was read back from Tempo. OpenTelemetry JS is on the 3.x line (`sdk-trace` replaces `sdk-trace-base`/`-node`; `SimpleSpanProcessor({ exporter })`). Log shipping to Loki and auto-instrumentation are left to 0.8. npm 12 quirk: the first `npm install` into a new workspace can silently install nothing; check `package.json` after.

### ☑ 0.6 `packages/contracts`
- **Build:** event envelope (§12) as Zod schema; UUIDv7 helper; first event schemas (donation, ledger entry, audit); export to JSON Schema; version rules.
- **Prove:** tests reject an event with a missing field or raw PII field names; JSON Schema files generate in the build.
- **Notes:** 139 tests. Events: `donation.succeeded`, `ledger.entry.posted` (the schema also enforces per-currency balance, LED-1) and `audit.recorded`, all v1. PII field names are refused when an event is *defined*, at any depth, using the logger's own list (moved here as `isSensitiveKey`); open objects and records are refused too, since they would let PII through. Money travels as `{ amount_minor: string, currency }` via a Zod codec, never a JSON number. Version rules (in `packages/contracts/README.md`): published schemas in `packages/contracts/schemas/` are frozen byte for byte, published versions stay registered, and versions run from 1 with no gaps on one topic. `npm run build` writes `dist/schemas`; Ajv validates the published files independently of Zod. Planted bugs (PII guard, strict guard, ledger balance) and a real breaking edit to v1 were all caught. Shared `vitest.shared.ts` makes tests resolve sibling packages from source; without its `ssr` block, tests silently used a stale `dist/`.

### ☑ 0.7 `packages/db`, `packages/outbox`, `packages/inbox`
- **Build:** pg pool + migration runner; outbox table and relay to Kafka (polling with `FOR UPDATE SKIP LOCKED`); inbox table and a consumer wrapper that processes and records in one transaction.
- **Prove (Testcontainers):** kill the relay between DB commit and publish → the event is still delivered; deliver the same event twice → the handler's effect happens once; two relays running together publish each event once.
- **Notes:** Proven on real Postgres and Redpanda with SIGKILLed child processes. `FOR UPDATE SKIP LOCKED` alone broke per-aggregate order (a relay sent v7 before v3), so the relay also takes an advisory lock per aggregate before claiming rows, and refuses a row with an earlier unsent one outside its batch. Killed after Kafka's ack but before marking, a relay sends again; the inbox absorbs the duplicate. Consumers retry, then dead-letter to `dlq.<consumer>`; topics (and DLQs) are never auto-created, so they must be provisioned. A crashed consumer's partitions move only after its session timeout (30 s default). `pg` returns BIGINT as `bigint`. Kafka client is `@platformatic/kafka` (kafkajs is unmaintained; Confluent's needs a native build). Live Kafka and RabbitMQ trace tests deferred from 0.5 are done. `npm test` needs Docker running.

### ☑ 0.8 Service template
- **Build:** Fastify skeleton: `/health`, `/ready`, `/metrics`; RFC 7807 errors; Zod request/response validation; logger + tracing wired; graceful shutdown; `npm run new:service -- <name>` generator.
- **Prove:** a generated service starts, appears in Grafana (logs + traces), and its tests pass.
- **Notes:** Proven with a generated `notify-svc` on the local stack (then removed): its log line, linked trace and Prometheus target were read back through Grafana, and its tests passed. The shared parts live in `packages/service`; the generator writes a thin service on top, so fixes reach every service. Errors follow RFC 9457, which replaced RFC 7807 with the same format. Every route must declare its response schema; undeclared fields are never sent. Spans are scrubbed on export (a test showed a raw phone number leaving), and Fastify's messages that contain raw URLs are overridden. Service ports are 4000 + position in `databases.txt`. `infra:up` creates the event topics; each consumer's DLQ topic comes with its consumer. Generate real services in the step that builds them.

### ☑ 0.9 Brand foundation: `packages/ui`
- **Build:** Tailwind preset with brand tokens (§11.2, including `danger`); Plus Jakarta Sans and Inter (self-hosted via Fontsource); tabular numerals utility; `<Logo variant="full" | "symbol">` component built from the existing files in `logo/` (the logo is already drawn; do not redraw it, §11); favicon and PWA icons generated from `uplifta-logo.svg`; components: Button, Input, Select, Card, MoneyDisplay, StatusBadge, DataTable, EmptyState, Toast; a `/ui-kit` page showing all of them.
- **Prove:** contrast check passes AA for every text/background pair used; the `<Logo>` component renders byte-for-byte the same shapes as the files in `logo/`, at favicon size and full size.
- **Notes:** 36 tests in real Chromium, which needs `npx playwright install --with-deps chromium` once (and in CI, 0.11). axe checks the gallery page (`npm run ui-kit`), hover and phone width included; planted contrast and logo changes were caught. Sage on forest is 2.49:1 and fails AA, so it is not used, although §11.2 allows it. Vite rewrites small inlined SVGs, so the logo is loaded with `?no-inline`. The logo files have 30 units of margin where the clear-space rule needs 40; `<Logo>` adds the rest. `eslint-plugin-jsx-a11y` does not support ESLint 10; axe covers it.

### ◐ 0.10 Sandbox accounts **[YOU]**
- **Build (Claude):** `docs/sandboxes.md` with, for each provider, the sign-up link, what to request, which keys go in which `.env` variable, callback URL needs, and known limits. Set up a tunnel (cloudflared) script for callbacks.
- **[YOU]:** create accounts for PayPal (sandbox, D17), Safaricom Daraja, MTN MoMo Developer (Disbursements + Collections), Airtel Africa Developer, Vodacom M-Pesa Open API (Tanzania), Africa's Talking (sandbox). Put keys in `.env` (never committed).
- **Prove:** a smoke script calls each sandbox's auth endpoint and reports OK / pending approval / failed. Providers still pending stay on the simulator until approved.
- **Note:** approvals can take days, so this starts now and runs in the background. Record each sandbox's limits (e.g. test currencies, test numbers) in `docs/sandboxes.md`.
- **Notes:** Guide, `npm run sandbox:check` and `npm run tunnel` are done; left: the accounts and keys **[YOU]**. On 2026-12-15 Daraja, MTN disbursement, Vodacom and PayPal (replacing Stripe, D17) accepted real keys, and PayPal completed card payments in all seven currencies and a refund. PayPal refuses to save a card until Vault is switched on (needed by 1.6). Airtel awaits its approval; Africa's Talking accepted a real key on 2026-12-17; the MTN collection key is refused, but no step needs it. With fake keys, every sandbox login endpoint answered and refused them. Found for later steps: MTN's sandbox takes only EUR, needs version 4 UUIDs as `X-Reference-Id`, sends each callback once, and fixes the callback host per API user (2.8); Daraja may limit `OriginatorConversationID` to under 20 characters (2.7).

### ☑ 0.11 Continuous integration
- **Build:** GitHub Actions: install, lint, typecheck, unit tests, Testcontainers tests, build; secret scanning; dependency audit.
- **Prove:** CI passes on a pull request.
- **Notes:** Proven on pull request #1, whose first run failed on a test that could not read coloured output. Three jobs, no repository secrets, actions pinned to commits. The audit fails on high or critical advisories only. The secret scan covers the whole history; made-up test values go in `.gitleaksignore`, one finding per line.

---

## Phase 1 — Money in

**Done when:** a test donation is booked once, balanced, and visible in the audit chain.

### ☑ 1.1 Ledger schema
- **Read:** `docs/spec/07-ledger.md`, `docs/spec/05-cross-cutting.md`
- **Build:** `ledger-svc` migrations: `accounts`, `journal_entries`, `journal_lines`, `account_balances`, `fx_rates`; unique `(source_type, source_id, posting_kind)`; **deferred constraint trigger** that rejects an entry whose lines don't balance per currency; trigger rejecting `UPDATE`/`DELETE` on entries and lines; DB role with only the needed grants.
- **Prove:** SQL-level tests: an unbalanced entry fails to commit; an update or delete fails; a duplicate posting key is rejected.
- **Notes:** 52 SQL-level tests, run as the service's real role; planted bugs were caught, one only after a missing `TRUNCATE` test was added. A table's owner can disable its triggers, so the database now belongs to `ledger_svc_owner`, used only for migrations (`+owner` in `databases.txt`; `audit-svc` needs the same in 1.3). `infra:up` applies this to existing volumes. The database also refuses lines added to an entry after it is posted, a multi-currency entry without a rate, and a line in a currency its account is not open in. For 1.2: opening an account means a row in `accounts` and one in `account_balances` per currency, and the service must update balances itself. The check runs per line: an entry of 1,000 lines takes about a second to commit, usual ones a few milliseconds. ESLint needed more memory once a service existed, and its use grows with each workspace.

### ☑ 1.2 Ledger service API
- **Read:** `docs/spec/07-ledger.md`, `docs/spec/05-cross-cutting.md`
- **Build:** internal endpoints: create posting (idempotent), reserve / release / settle funds, get balances, account statement; chart of accounts seed (§7 LED-2); FX module: rate snapshots with `rate_id` (seeded rates plus an optional provider adapter); nightly balance check job.
- **Prove:** property test: any random sequence of valid postings keeps the books balanced; concurrency test: 50 parallel reservations against one fund never overdraw it; the nightly check finds a deliberately corrupted cached balance.
- **Notes:** The three proofs pass, and five planted bugs (no row locks among them) were caught. API and behaviour: `services/ledger-svc/README.md`. Settle and release share one posting key per attempt, so a transfer cannot be both paid and returned. The ledger checks every conversion against its rate; `fx_rounding` takes at most one cent per settled transfer. Programme funds are held in USD, and every rate is against USD, so a conversion always has USD on one side. The daily check also runs at start, because the demo machine is off at night. Rates are seeded; `FX_PROVIDER=open-er-api` adds real ones. Booking takes about 42 ms at p95 (target 50), and about 66 a second when all hit the same two accounts; 2.5 needs 50 a second per rail, so watch it there. **Still missing, by plan order:** endpoints have no authorisation (1.4) and send no `audit.recorded` events (1.3); until then the service listens on localhost only.

### ☑ 1.3 Audit service (Uplifta Trace backend)
- **Read:** `docs/spec/05-cross-cutting.md`, `docs/spec/12-events.md`
- **Build:** `audit-svc` consumes `audit.events`; writes hash-chained rows (§5.6); `GET /audit/verify` walks the chain; daily anchor job (local file now, S3 Object Lock later); `packages/audit-client` so every service emits audit events through the outbox.
- **Prove:** editing any row directly in the DB makes verify report the exact row; replaying the same event twice adds one row.
- **Notes:** Both proofs pass; the tamper test edits every column in turn, down to a microsecond, and six planted bugs were caught. Verification also finds deleted and replaced rows. Two kinds of damage (newest rows gone, whole chain rehashed) show only against an anchor, so rows newer than the last anchor are not yet protected from them. Locally an anchor is only a read-only file; 5.2 moves them to S3 Object Lock. Audit events are retried until stored, never dead-lettered unless unreadable. The ledger now audits entries, accounts and rates, with itself as the actor: **1.4 must pass the real caller** (`services/ledger-svc/src/audit.ts`) and restrict `GET /audit/verify`. Every new service calls `recordAudit` for each change (`packages/audit-client/README.md`). The extra event costs the ledger some speed: booking is now 45-49 ms at p95 (target 50) and 54 a second when all hit the same two accounts (2.5 needs 50).

### ☑ 1.4 Auth
- **Read:** `docs/spec/05-cross-cutting.md`
- **Build:** Keycloak realm (roles from §5.4, MFA for staff, test user per role); `packages/auth` with JWT verification, role + attribute checks, service-to-service tokens.
- **Prove:** tests: each role can call only its allowed endpoints; a service token can't be used as a user; expired tokens fail.
- **Notes:** The three proofs pass; every ledger and audit endpoint is tried as all 9 roles and all 12 services, and eleven planted bugs were caught. How it works: `packages/auth/README.md`. Every route must now say who may call it, or the service does not start. Services sign their own one-minute tokens with a key each, so they can trust each other while Keycloak is down. Staff without a one-time code are refused twice: by Keycloak and by our own check. `infra:up` loads the realm, replacing it when its file changes, and generates the keys; `npm run -s token -- auditor` prints a token. The ledger's audit events now name the caller. The realm's tests need a whole machine to start Keycloak, so they are `npm run test:realm`, not part of `npm test`; CI runs both. `npm test` now uses two workers: with three, this four-core machine was so busy that unrelated tests timed out. If they still do, `npm run infra:down` first. Checking a token takes about 1 ms, 1-4 ms at p95; ledger booking (45-49 ms in 1.3, target 50) was not measured again, so do that in 2.5. For later steps: 1.5 decides whether browsers hold tokens or the gateway does (the spec's BFF and secure cookies suggest the gateway; the three apps are public PKCE clients for now); 1.8 must open allocation to finance roles; 1.9 adds donor sign-in by magic link, and locally donors have only the test user; 2.5 needs a second `finance_approver` test user.

### ☑ 1.5 API gateway
- **Read:** `docs/spec/05-cross-cutting.md`
- **Build:** routing to services; authN; rate limits in Redis (per IP, per principal); **Idempotency-Key store** (§5.2); trace ID creation; CORS, CSP and security headers.
- **Prove:** same key + same body returns the stored response without hitting the service; same key + different body returns 422; two simultaneous requests with one key → one executes, the other waits or gets 409.
- **Notes:** The three proofs pass (the second of two simultaneous requests gets 409), and eleven planted bugs were caught. How it works: `services/api-gateway/README.md`. The owner decided that the gateway checks users' tokens and stores none (D19, ADR-0006), so services now refuse them and accept only the gateway's signed context. Real tokens from Keycloak went through gateway, ledger and audit; a read takes 17 ms, 39 ms at p95. Stored responses are encrypted with the sender's key, which is not stored, because they can hold personal data. **Every mutating endpoint from 1.6 on must treat a repeated `Idempotency-Key` as the same request:** after a timeout or a 5xx the gateway passes the repeat on, since the outcome is unknown. Public mutations do not exist yet, so the proofs use a stand-in service. Rate limits are off while Redis is down (logged as an error). For 1.6: routes for callers who may or may not be signed in, webhooks without an `Idempotency-Key`, and a way to pass on the client's address for risk rules. For 1.9: the web apps' own CSP, and tokens kept in memory only. For 5.1: set `TRUSTED_PROXIES` to Caddy, or everyone shares one limit.

### ☑ 1.6 Donations with PayPal
- **Read:** `docs/spec/06-donations.md`, `docs/spec/05-cross-cutting.md`, `docs/spec/07-ledger.md`, `docs/spec/12-events.md`
- **Build:** `donation-svc`: `PaymentGateway` interface; PayPal adapter (Orders API, hosted card fields, webhooks with signature check); donation state machine (§6.2); monthly gifts by charging a saved card; refunds and disputes; outbox events. Ledger consumer books donations, fees, refunds.
- **Prove:** with PayPal's sandbox test cards: success, decline, 3-D Secure, refund and dispute all end in the right state and the right ledger entries; replaying a webhook 5 times books once; a real sandbox webhook arrives through `npm run tunnel`.
- **Notes:** How it works: `services/donation-svc/README.md`. Success, decline, 3-D Secure, refund and a monthly charge of a saved card were proven in PayPal's real sandbox (`npm run test:paypal`, not in CI); a real GBP gift and its refund went through gateway, donation-svc, Kafka and ledger to the right entries. **Disputes are proven against a stand-in only:** PayPal's API cannot open one for a card payment. Real webhooks arrived through `npm run tunnel`, and PayPal resending one five times booked nothing twice; a replay of ten, five of them at once, is a test. Of sixteen planted bugs, thirteen were caught and two more after adding tests; the last is harmless because a database rule covers it. Webhooks are only a reason to ask PayPal, so a lost one costs only a few seconds. `confirm` takes about 4.5 s, nearly all of it PayPal. The sandbox showed that PayPal takes the money while a 3-D Secure question is still open; `confirm` now checks first. `donation.succeeded` has a version 3 with the gateway's fee. Guests can give without an account and no email is stored yet. Refunds are full, and for `finance_approver` only. For 1.7: `confirm` and the card fields in `src/donations.ts` assume a card; `method` is fixed to "card". For 1.8: **a refund or dispute of a gift that is already allocated would be refused by the ledger** (`insufficient_funds`) and go to `dlq.ledger-svc`; that stays so for now (D22). For 1.9: PayPal's card fields with `gateway_order`, the donor's email for receipts, a message for a gift that lapsed. For 1.10: the gateway must pass on the client's address, and the card fingerprint is our own keyed hash (D21). New consumers of `donation.events` must know all its event types, or unknown ones go to their dead-letter topic.

### ☑ 1.7 M-Pesa donations (Daraja C2B STK push)
- **Read:** `docs/spec/06-donations.md`, `docs/spec/08-payouts.md`
- **Build:** Daraja adapter for STK push behind the same `PaymentGateway` interface; callback handling and status query.
- **Prove:** a sandbox STK push for KES ends as `succeeded` and is booked once; a missing callback is resolved by status query.
- **Notes:** One push per gift: Daraja accepts a repeated one and prompts the donor again. A push whose answer was lost stays `processing` until its callback comes, and is reported after a day. Callbacks are unsigned, so each gift has its own secret callback address. Safaricom's `CheckoutRequestID` ends with the donor's phone number, so it is stored encrypted; the log and trace scrubber also removes it. Prompts go to Safaricom's test number only.
- **Proven:** in the real sandbox, through the tunnel: prompt, callback and end in 6 s; without a callback, the status query settles it (`npm run test:daraja`). **The sandbox's test number never pays**, so a paid gift is proven only with a stand-in for Safaricom, through every service: five callbacks booked it once, and with no callback at all it was booked after 94 s. Fifteen planted bugs are all caught.
- **Left for 2.7:** refunds of M-Pesa gifts (reversal API, operator credentials); until then they answer `refund_not_supported`. M-Pesa's fee is not reported, so the ledger books none.

### ☑ 1.8 Allocation to programmes
- **Read:** `docs/spec/07-ledger.md`, `docs/spec/06-donations.md`, `docs/spec/05-cross-cutting.md`
- **Build:** programme fund accounts; allocation of unallocated donations to programmes at a locked FX rate; restricted gifts auto-allocate to their programme; admin endpoint for manual allocation (finance roles only, audited).
- **Prove:** a GBP gift restricted to Malawi lands in the Malawi programme fund in USD reporting terms with the rate ID recorded; rounding goes to `fx_rounding`; totals reconcile.
- **Notes:** The ledger now follows each gift, not only the pool per currency: a pool cannot tell a gift for Malawi from one for Kenya, and would have paid the refund of an allocated gift with other donors' money. A country's gifts go by themselves only while it has exactly one programme; otherwise finance decides. Finance uses `POST /api/ledger/allocations` and `GET /api/ledger/allocations/waiting`; restrictions hold for them too. Each gift is worth its own conversion and the cents that differ from the total go to `fx_rounding`.
- **Proven:** live, a GBP 50.00 gift for Malawi through PayPal was USD 64.10 in Malawi's fund 2.8 s after it was paid, with its rate id. A property test runs random gifts, refunds, disputes and allocations at once: no cent lost, no restriction broken. Sixteen planted bugs are all caught. A dispute that was refused and later won brings nothing back. The nightly check compares all gifts with the pool.
- **For later:** registry-svc (2.2) must open programmes with their country: `PUT /programmes/:id/accounts` `{ country }`. Restricted gifts are allocated within seconds, so most of their refunds and disputes are refused by the ledger (D22), while the provider has paid the donor back. Until D22 is revisited, each needs a person.

### ☑ 1.9 Uplifta Connect (donor web)
- **Read:** `docs/spec/06-donations.md`, `docs/spec/02-product.md`, `docs/spec/11-brand.md`
- **Build:** `connect-web`: landing (styled per CLAUDE.md §11), give flow (amount, currency picker, one-off/monthly, restriction), PayPal card fields, M-Pesa for KES, thank-you + receipt, donor sign-in by magic link, giving history, manage monthly gift. `notify-svc` v1: receipt emails (Mailpit locally).
- **Prove:** Playwright: full give flow with a test card; double-clicking "Donate" charges once; receipt email arrives; pages pass an axe accessibility scan; mobile layout checked at 375 px.
- **Notes, refunds (D23, ADR-0007):** the ledger holds a gift's money before PayPal is asked, under the lock a payout's reservation takes. Donors get back what no payout has used; otherwise finance reviews their request, and needs `override_disbursed`, a reason and `coverage_source`. Proven live in PayPal's sandbox: a donor's GBP 20.00 gift left Malawi's fund and was refunded; one reserved for a payout was refused, then refunded from the reserve while the families' money stayed. 19 planted bugs were caught.
- **Notes, website and sign-in (D24, ADR-0008):** the proofs pass in a real browser against the real services, with stand-ins for PayPal and Safaricom (`apps/connect-web/test`). How it works: the READMEs of `connect-web`, `signin-svc` and `notify-svc`. `npm run test:paypal-fields` repeats the card journeys with PayPal's own fields in its sandbox (not in CI): a gift charged once despite a double click, a refused card, a monthly gift made, stopped and refunded, and the bank's 3-D Secure page, which PayPal's test cards never trigger by themselves, so that one uses an order made to ask and is not paid. This found three faults the stand-in had hidden: fields cut off at the bottom, "something is missing" shown for a complete card because PayPal's fields report late, and a lost connection after the card was taken that asked for the card again. Of 14 planted bugs in sign-in, receipts and emails, 11 were caught and the other three after the tests were made stricter. Donors' addresses are stored encrypted, and are in no event or log. A gift made as a guest is not added to an account with the same address. The words are in one file, in English only.
- **For later:** 1.10 needs the donor's network address from the gateway. 4.1 fills `general_reserve` from the bank statement. Nobody carries out a donor's wish to help elsewhere yet. Disputes keep rule D22. 5.1 must serve the site and the API from one origin, over HTTPS, with the headers in `vite.config.ts`.

### ☑ 1.10 Donor risk rules v1
- **Read:** `docs/spec/06-donations.md`, `docs/spec/05-cross-cutting.md`
- **Build:** `risk-svc` with a rules engine; donor rules: velocity by IP / card fingerprint / email, card-testing pattern, large-gift sanctions check against a mock list.
- **Prove:** a simulated card-testing burst is blocked; normal donors pass; risk decisions are audited.
- **Notes:** The three proofs pass, and all 23 planted bugs are caught, five of them after adding or correcting tests. How it works and every limit: `services/risk-svc/README.md`. `donation-svc` asks twice: when a gift is made, and when the card is known but no money has moved. Of 50 stolen cards tried at one moment, 7 reach PayPal; one after the other, 5 do, and their network is refused for 24 hours unless a `risk_analyst` lifts it. Proven live in PayPal's sandbox: one card keeps one fingerprint (D21), a declined card is noted, and a first gift of EUR 550 went through the bank's 3-D Secure page and was paid. `risk-svc` gets keyed hashes only and forgets them after 180 days. **From about 1,000 dollars a gift needs the donor's full name**, because neither PayPal's optional field nor M-Pesa gives us one to look up; it is not stored. While `risk-svc` is down, smaller gifts go ahead and are screened later, large ones wait. Declined payments are now announced (`donation.payment_declined`). Also fixed: the website's card form hung when the bank refused twice for the same reason. For 3.5: a wrong match with the sanctions list can only be seen, not cleared; that needs the case workflow. Card testing from many networks at once, with a new card, address and gift each time, is not recognised. For 5.1: without `TRUSTED_PROXIES`, all donors share one network.

---

## Phase 2 — Money out

**Done when:** a batch is approved by two people and paid, with no duplicates under chaos tests.

### ☑ 2.1 Vault service
- **Read:** `docs/spec/05-cross-cutting.md`
- **Build:** `vault-svc`: tokenise / detokenise; AES-256-GCM envelope encryption with keys wrapped by Vault transit; keyed HMAC blind index for lookups; allow-list of callers per field (§5.5); every detokenisation audited.
- **Prove:** stored rows contain no readable PII; a caller not on the allow-list is refused; blind-index lookup finds a match without decrypting; key rotation re-wraps data keys.
- **Notes:** The four proofs pass against a real Vault, and all 21 planted bugs are caught, one of them after correcting a test. How it works, and who may read which field: `services/vault-svc/README.md`. Proven live: after `infra:rotate-key`, `infra:down` and `infra:up`, an older phone number still opens, its key is re-wrapped, and each read is audited. The local Vault now keeps its keys on disk (D25), so **`.env` must be kept**: it holds the unseal key. Which staff roles may read which field was not in the spec and is a first choice. For 2.2: `registry-svc` sends values to `POST /tokens` and stores only the tokens. For 3.3: names have no index, so fuzzy matching of names needs a design, because the registry does not hold them. For 3.7: photos need storage of their own; `vault-svc` takes short texts only. Retention periods per field and the purge job (§5.5) are in no step yet.

### ☑ 2.2 Registry, minimal
- **Read:** `docs/spec/09-beneficiaries.md`, `docs/spec/05-cross-cutting.md`
- **Build:** `registry-svc` with programmes, cycles, beneficiaries (tokens only) and payout instruments, plus a seed script, so payouts can be built before full KYB in Phase 3.
- **Prove:** seed creates two programmes (Kenya, Malawi) with approved beneficiaries.
- **Notes:** Proven live against the real Vault and ledger: `npm run seed:demo` makes both programmes with 30 and 20 approved beneficiaries, and seven in other states that must never be paid; a second run adds nothing. All 20 planted bugs are caught, one after adding to a test. How it works: `services/registry-svc/README.md`. The service has **no way to add a beneficiary or a payout number**, because it would skip the checks of 3.1 and 3.2; only the seed can. For 2.3: `payout-svc` reads `GET /cycles/:id` and its payees, and keeps its own copy. For 2.9: the Malawian beneficiaries' language is Chichewa (`ny`), and messages are planned in English and Swahili only. `npm run dev` now allows more than ten programs at once. Also fixed: `vault-svc` tries its daily upkeep again if Vault is slow at the start.

### ☑ 2.3 Payout batches with maker-checker
- **Read:** `docs/spec/08-payouts.md`, `docs/spec/05-cross-cutting.md`, `docs/spec/07-ledger.md`
- **Build:** `payout-svc`: create batch from a programme cycle; risk screen; approvals with separation of duties (maker ≠ checker; two approvers above a threshold; admins can't approve); funding by ledger reservation; batch state machine (§8.1).
- **Prove:** tests for every SoD rule; approving twice is harmless; a batch larger than the fund balance can't be funded.
- **Notes:** Proven live through the gateway: the Kenyan batch (KES 90,000, $690.98) needed two approvers, was refused an empty fund, and was funded after a deposit; the Malawian one needed one approver and was cancelled. How it works: `services/payout-svc/README.md`. A batch can be `cancelled` until it is funded, and a second approver is needed above $600 (D26). `risk-svc` holds back two kinds of payee so far: a number changed less than 7 days ago, and more than about $1,500 for one person; the rest of §9.4 is 3.5. New demo user `finance-approver-2`. For 2.5: a transfer keeps the number and state its beneficiary had when the batch was made, so check both with the registry before sending.

### ☑ 2.4 Rails package and simulator
- **Read:** `docs/spec/08-payouts.md`
- **Build:** `packages/rails` with the `PayoutRail` interface (§8.4); `rail-simulator` service imitating each rail's API shape, with chaos settings: latency, timeout after acceptance, duplicate callbacks, out-of-order callbacks, insufficient float, wrong account name, statement generation.
- **Prove:** contract tests run the same suite against each simulated rail.
- **Notes:** One suite runs against all eleven rails, and 22 planted bugs are caught. The simulator took 107 payments a second on one rail, and lost no callback. How it works: `packages/rails/README.md`, `services/rail-simulator/README.md`. An adapter says `failed` only when that is certain; whatever else it does not understand is `RailUnclear`. "Not found" counts as failed only two minutes after sending. **The adapters refuse any address but the simulator's** until 2.7, 2.8 and 4.2 connect the sandboxes, and the provider codes written from memory must be checked there. Run `infra:up` once more: it generates `RAIL_SIMULATOR_SECRET`. Admins change the misbehaving through the gateway. Also fixed: traces could show a phone number without its country code, as Airtel wants it, in an address. For 2.5: attempts need version 4 UUIDs, callbacks arrive at `/rail-callbacks/<rail>/<kind>/<reference>/<secret>` on `payout-svc`, and `pending` must never undo `paid` or `failed`. For 3.2: the names the simulator gives are made up from the number, not those of the seeded people.

### ☑ 2.5 Payout saga
- **Read:** `docs/spec/08-payouts.md`, `docs/spec/05-cross-cutting.md`
- **Build:** transfer + `transfer_attempts` tables; saga state machine (§8.2) persisted; RabbitMQ topology: one queue per rail, delayed-retry queues, DLQs; per-rail rate limiter in Redis; dispatcher workers using `SKIP LOCKED`; kill switches per programme / country / rail.
- **Prove:** unique `(beneficiary_id, programme_cycle_id)` blocks a second payout; flipping a kill switch stops new dispatches within seconds while in-flight sagas finish.
- **Notes:** Both proofs pass, 27 planted bugs are caught, and it was run live: the Kenyan batch left from 2.3 was paid in full, and of a Malawian one the stopped rail's ten payments waited until a finance approver lifted the stop. How it works: `services/payout-svc/README.md`. **Speed: about 30 payments a second on one rail, not the 50 of §13.** The development machine's four cores were all busy with the simulator, Postgres and Docker, and a second copy of the service did not help, so measure it again in 2.11, on a bigger machine. Choices the spec leaves open: `pay_on` is not enforced, so a funded batch goes out at once; many roles may stop payments, only a finance approver may let them go on. A stop keeps back everything that is not yet at the rail; whatever is past it in that moment, at most ten per rail and copy, still goes out. For 2.6: attempts wait as `unknown` (and `accepted_by_rail`, if the callback never comes); `queryStatus` needs the attempt's `reference` and `submitted_at`; a new attempt gets the next `number`, and the database allows it only once the one before has `failed`, though a transfer that is `failed` cannot go back to `funds_reserved` yet. For 2.9: nothing is settled in the ledger yet, batches stay `dispatching`, and the ledger takes the attempt's `id`, not its `reference`. The ledger's booking speed was not measured again: sending makes no bookings, so do it in 2.9.

### ☑ 2.6 Unknown-outcome handling
- **Read:** `docs/spec/08-payouts.md`, `docs/spec/05-cross-cutting.md`
- **Build:** timeout sweeper; `UNKNOWN` state; status query before any retry; retry reuses the business reference; `MANUAL_REVIEW` queue after the window.
- **Prove:** simulator "timeout after acceptance" → no second payment, transfer ends `CONFIRMED` after the status query; "really failed" → exactly one retry succeeds.
- **Notes:** Both proofs pass against the real simulator, on a rail that answers the question at once (Airtel) and on one that calls back (M-Pesa), and 18 planted bugs are caught. A property test lets a rail do whatever it likes, with every command arriving twice: nobody is paid twice. Live: of 30 payments, 20 lost every answer and callback and were confirmed by asking, 10 failed and went out once more; 30 were paid. How it works: `services/payout-svc/README.md`. "The business reference" is the transfer; each attempt has a reference of its own, as ADR-0005 says. Choices the spec leaves open: a rail is asked for 6 hours (`PAYOUT_REVIEW_AFTER_MINUTES`), then a person gets it; at most three attempts, and only for reasons that may pass. Everything else that fails goes to `manual_review` too, because the one-payment-per-cycle rule would otherwise leave somebody unpaid with nobody knowing. Added, because ADR-0005 asks for it: a review ends only when one finance person says what happened and a finance approver who is somebody else agrees; the database checks that. For 2.9: a retry keeps its reservation, so there is no `RESERVE_RELEASED` yet; release it only for transfers that end as `failed`. A payment that people resolved as `paid` may belong to an attempt marked `failed`: settle the one that has a `rail_id`. For 2.10: the endpoints for the review queue and the attempt history are there.

### ☑ 2.7 M-Pesa B2C adapter (Daraja sandbox)
- **Read:** `docs/spec/08-payouts.md`
- **Build:** OAuth token caching; security credential from the sandbox certificate; B2C request with result and queue-timeout URLs; result callback parsing; Transaction Status query (also asynchronous, via callback); account name from the result where available. Refunds of M-Pesa gifts through the reversal API (left from 1.7).
- **Prove:** sandbox payout to a Daraja test number ends `CONFIRMED`; a duplicated callback books once.
- **Notes:** Proven in Safaricom's real sandbox, through every service: a batch of 30, of whom 20 by M-Pesa, all confirmed, none twice. One request got an HTTP 500; asking showed that it had never arrived, and it went out once more. One callback sent five times changed nothing, and neither did a later "failed" or a forged address. The sandbox stays off unless `PAYOUT_SANDBOXES` names the rail, and pays its test phone only. It showed three mistakes in our status query, which the simulator had shared: the name of our reference, whose id the answer carries, and the code for "not found". Both are corrected, and tested with what the sandbox really sent. Refunds of M-Pesa gifts work with a stand-in through `donation-svc`, and in the real sandbox at the gateway adapter; not end to end, because its test number never pays a gift. 24 planted bugs are caught. The test run that failed once in 2.5 without showing why did so again, and it was a real mistake: a `payout-svc` told to stop while it connected to RabbitMQ never did. Fixed. For 2.9: the fee of a payout (KES 33.60) is only in the status answer, not in the callback. For 2.10: a batch whose payments are all confirmed still says `dispatching` (2.9 ends it).

### ☑ 2.8 MTN MoMo Disbursements adapter (sandbox)
- **Read:** `docs/spec/08-payouts.md`
- **Build:** API user/key provisioning script; token caching; transfer with our `X-Reference-Id`; status polling (`GET transfer/{referenceId}`); account-holder check; sandbox currency mapping if the sandbox only accepts a test currency (record in `docs/sandboxes.md`).
- **Prove:** sandbox transfers using MTN's test numbers reach success, failure and pending outcomes, and each is handled correctly.
- **Proven:** `npm run test:mtn-payouts` against the real sandbox: paid once though sent twice, twelve kinds of failure, one that stays pending, and one MTN never heard of. `payout-svc` with twelve payments to the real sandbox (the waiting shortened): the normal and the delayed one confirmed, failures that may pass tried three times, the others once, and the one that stays pending given to a person and never sent again. The planted bugs are all caught. Not run through the whole platform: there is no Ugandan programme in the demo data.
- **Notes:** One euro stands for one shilling. Payments go to a number that is nobody's, or to a test number that `+256 770 123 450` to `463` stand for. MTN shows a payment only to the API user that made it, so each attempt now keeps the account that sent it, and no other is asked; this also covers a rail switched between simulator and sandbox. We ask MTN instead of taking callbacks, because it ties them to one host per API user. Found and corrected in adapter and simulator: the failure reason is a string, and a name comes in parts.

### ☑ 2.9 Booking outcomes and notifying beneficiaries
- **Read:** `docs/spec/08-payouts.md`, `docs/spec/07-ledger.md`, `docs/spec/05-cross-cutting.md`
- **Build:** ledger postings for settle / release; `notify-svc` SMS through the Africa's Talking sandbox (detokenises phone at send time only); message templates in English and Swahili.
- **Prove:** a paid transfer moves funds `payout_reserved → rail_float` once; the SMS appears in the Africa's Talking simulator; logs contain no phone numbers.
- **Notes:** Run live through every service with SMS in Africa's Talking's real sandbox: a batch of 30 was paid, booked and texted within half a minute, $690.98 left the reserve and KES 90,000 the two floats, the batch ended as `completed`, and no log or dump of the two databases held a phone number. 110 payments left from earlier demos were booked too. The sandbox accepted all 30 messages; **seeing them in its simulator is left to a person [YOU]**, because the page opens only in a browser (`docs/sandboxes.md`). 26 planted bugs are caught, three after adding to tests. How it works: `services/payout-svc/README.md` (Booking) and `services/notify-svc/README.md`. Decided on the way: a failed payment keeps its reservation until two people give it up (D27). `payout.transfer_changed` is now version 2, with `booked` and `reserve_released`. Added, because the ledger refuses a float below zero and nothing fills one before 4.1: `npm run seed:demo` puts the worth of $10,000 on every rail. Choices the spec leaves open: messages go out when the rail confirms, not when the books do; languages without a template, such as Chichewa, get English; all sandbox messages go to one test phone, since the demo's numbers are refused there. **Booking does 18 payments a second** for one batch on the development machine (§13 wants 50 for payouts): all change the same two balances. Nobody is paid later for it; measure it again in 2.11. For 2.10: a transfer shows its `booking_problem`. For 4.1: the rails' fees are not booked, and a rail that says "paid" after the release is only logged. For 4.3: `BENEFICIARY_HELP_NUMBER` is a placeholder.

### ☑ 2.10 Uplifta Admin shell: Pay and Trace
- **Read:** `docs/spec/02-product.md`, `docs/spec/08-payouts.md`, `docs/spec/05-cross-cutting.md`, `docs/spec/11-brand.md`
- **Build:** `admin-web` with sign-in, role-based navigation for all modules (§2), and the first modules: **Programmes** (list/detail), **Pay** (batches, create, approve, transfer tracker with attempt history, manual review queue, kill switches), **Trace** (audit log viewer, chain verify button, ledger explorer).
- **Prove:** Playwright: maker creates, checker approves, transfers progress live; a maker can't see the approve button for their own batch, and the API refuses it anyway.
- **Notes:** 13 journeys in a real browser against the real services; only Keycloak is a stand-in there. A batch of 30 is prepared, approved by two people and paid while the maker's page, never reloaded, follows it. Also proven: review by two people, kill switches, a changed audit row found by the chain check, a double click and a lost answer making one batch, axe on every page visited, and 375 pixels. Five planted bugs are caught, one after adding to a test. **Checked by hand-run script against the real Keycloak:** sign-in with a one-time code, reload, renewal after five minutes and sign-out, as the auditor; payments were not run through it. How it works: `apps/admin-web/README.md`. Added for it: `GET /audit/events`, `GET /accounts` and `GET /entries/:id` in the ledger, and `progress` on a batch. Found on the way: **Connect's browser tests had not started since 2.9**, because their topic list lacked `payout.transfer.events`; they pass again (14), and both stacks now create every topic. Choices the spec leaves open: progress comes by asking again every 1.5 seconds, not by a push; modules not built yet are in the menu, marked "Later"; staff and beneficiaries appear by the end of their id, because tokens hold no names. Not there yet: allocating gifts and refunds have no page in Admin, only the API. A payment that Airtel refuses without a reason waits two minutes before it is asked again (2.6), so it shows as failed meanwhile. For 2.11: `startServices` in `packages/test-utils` runs services as processes that can be killed.

### ☑ 2.11 Chaos suite
- **Read:** `docs/spec/08-payouts.md`, `docs/spec/13-targets.md`
- **Build:** `npm run test:chaos`: runs batches against the simulator with every chaos setting on, and kills services (payout, ledger, relay, RabbitMQ consumer) mid-batch.
- **Prove:** after every scenario: **zero double payments**, ledger balanced, every transfer in a final state or `MANUAL_REVIEW`, audit chain verifies. A batch of 3,000 completes within rail limits. _Changed on 2026-12-18, agreed with the owner: it was the 100,000 of §8.1 EGR-7, which moved to 5.2._
- **Notes:** The suite passes, 17 of 17 in 13.5 minutes: six batches of 200, every rail misbehaving in every way, and services, Kafka and RabbitMQ killed or frozen in the middle. Who was paid is counted in the rails' own books. Two bugs planted on purpose, people paid twice and lost audit events, were caught. The batch of 3,000 (`CHAOS_TRANSFERS=3000 npm run test:chaos:large`) was paid and booked once each in 4.6 minutes, no rail beyond its pace, and the audit chain was whole. **A batch of 100,000 has not been shown to complete:** the furthest attempt was priced and approved, and then stopped with about 3,700 paid, because booking was too slow. Found and corrected on the way: a lost status question was asked again only after 30 minutes, now 10; a batch of 100,000 could not be priced within a statement's time limit, so it is now priced 5,000 at a time, and the database checks a payment's steps only when its status changes; booking went one payment at a time, 2.3 a second on a busy machine, so the ledger now books up to 100 of a batch and rail together (`POST /funds/settle-many`), and keeps up with sending. **Still slow, for 5.2:** sending came to 10.8 payments a second over three rails on the 4-core development machine (§13 wants 50 for each rail), and the audit trail takes in about 50 events a second, with nine events for each payment.

### ☑ Milestone: first demo
- **Prove:** `docs/demo-script.md` v0 runs end to end: donate £50 → allocate → batch → two approvals → paid via Daraja sandbox + simulator → one timeout resolved safely → Trace verifies. Record a short screen capture.
- **Notes:** `npm run demo` does all of it in a real browser and records it, in under three minutes: £50 by card in PayPal's sandbox, allocated to Siaya, a batch of 30 approved by two people, 20 paid through Safaricom's sandbox and 10 through the simulated Airtel, and an unbroken audit chain. Airtel lost every answer and callback, so all ten payments became unknown and were asked about: one attempt each, and Airtel's own books show ten payments. The recording stays in `.data/demo/`, which git ignores. Allocating a gift and adding a cycle have no page in Admin, so the demo does them through the API. The fund needs more than £50 for a batch, so sandbox gifts top it up first. **Full `npm test` at the end of the phase: all 26 projects pass, 1,705 tests.**

---

## Phase 3 — Know Your Beneficiary and Uplifta Field

**Done when:** a beneficiary enrolled offline syncs, is deduplicated, verified and paid.

### ☑ 3.1 Registry, full
- **Read:** `docs/spec/09-beneficiaries.md`, `docs/spec/05-cross-cutting.md`
- **Build:** census (target areas as H3 cells, households); beneficiary lifecycle state machine (§9.1); consent records; payout instrument registered via an **independent agent** (agent ID required; no staff entry path); optimistic locking; programme templates for emergency mode.
- **Prove:** tests: a non-censused enrollment is flagged for review; staff can't set a payout number; illegal state transitions are refused.
- **Notes:** How it works: `services/registry-svc/README.md`. An **independent agent** signs each payout number with its own key, of which we have only the public half; one person proposes an agent and a risk analyst approves it. The spec asks for an agent's ID only, so this is a first choice. Whoever was not counted, was counted after the announcement or lives outside the area is flagged, never refused. A new number for somebody already checked puts them on hold. All 14 planted bugs are caught. For 3.4: nothing moves anybody from `verified` to `eligible` yet, so only the seed's people can be paid. Nothing moves them from `approved` to `active` after their first payment either; that is in no step yet. For 3.7: consent keeps a hash of the signature or recording, and the file itself still has to be uploaded.

### ☑ 3.2 Verification (Uplifta Verify)
- **Read:** `docs/spec/09-beneficiaries.md`, `docs/spec/05-cross-cutting.md`
- **Build:** mock national ID registries per country in the simulator; verification queue; enroller ≠ verifier; wallet name match (fuzzy) where the rail supports lookup; back-check tasks: random sample + all flagged.
- **Prove:** an enroller can't verify their own record; a name mismatch below threshold holds the beneficiary; sample rate is configurable per programme.
- **Notes:** Proven live through the gateway, with real sign-ins: one person was verified, another was held because their phone was in a relative's name (score 83), called by a risk analyst, released and verified. Nothing about them was in the logs or the databases, and the audit chain was unbroken. **The registry reads no names:** `vault-svc` compares them and gives back a score, and the verifier types the ID number again from the card. Names have to be 85 alike (80 in an emergency), and 10% are called back (5%): first choices, set per programme. Whoever a rule set aside is called before anybody releases them. Safaricom and Vodacom do not say whose number it is, and the name on a sandbox's test number is nobody's, so those pass without this check. Of 15 planted bugs, two were caught only after correcting a test. The live check also found that a refused agent was told "service unavailable". For 3.3: `nameScore` in `vault-svc` can score names there. For 3.8: staff cannot reveal a phone number through the gateway yet, so a caller has no way to look it up.

### ☑ 3.3 Deduplication
- **Read:** `docs/spec/09-beneficiaries.md`, `docs/spec/05-cross-cutting.md`
- **Build:** exact match via blind index (national ID, phone); fuzzy candidates by place and by keyed lookups in `vault-svc` (D30, ADR-0009), scored with Jaro-Winkler/Levenshtein on normalised names, date-of-birth window and neighbouring H3 cells; thresholds → auto-flag / human review; shared phone or agent counts.
- **Prove:** a test set with known duplicates (name order swapped, spelling variants, same phone) is caught; a precision/recall report is printed.
- **Notes:** How it works: ADR-0009 and the READMEs of `vault-svc` and `registry-svc`. The owner chose place plus keyed lookups in the vault over `pg_trgm` (D30). On 240 planted duplicates among 1,000 made-up people, half of them elsewhere: 94.2% found, 90.8% of those named are right, and 99.6% of those scored 90 or more. Swapped and misspelled names, a missing middle name and wrong birth dates are all found; 14 of 40 with both names mistyped are not, because they live elsewhere. Real people will differ. Proven live: somebody enrolled again 600 km away, with another ID and spelling, was flagged at 98, and no database or log held their data. The thresholds (90 and 75, three others on one number, 60 people per agent and day) are first choices. Two planted bugs showed weak privacy tests, now corrected. People past verification before this, and the seed's, were not looked at.

### ☑ 3.4 Eligibility rules
- **Read:** `docs/spec/09-beneficiaries.md`
- **Build:** versioned JSON rule sets per programme; evaluator that stores which rules passed and the version.
- **Prove:** changing the rule set creates a new version and doesn't change past decisions; explanations show in the API.
- **Notes:** How it works: `services/registry-svc/README.md`. A programme manager runs the decisions, a page at a time; nothing runs them by itself. A rule that does not hold is `accepted` if a person had looked into that very doubt and released them: a first choice, so that not being counted means a closer look and not a refusal (KYB-1). Proven live up to `approved`. The precomputed poverty score of §19 is not a fact yet: nothing supplies one. Nothing moves `approved` to `active` after the first payment yet.

### ☑ 3.5 Fraud and insider-risk signals
- **Read:** `docs/spec/09-beneficiaries.md`
- **Build:** `risk-svc` beneficiary and officer rules (§9.4); fraud case workflow (open, investigate, confirm, close); fraud-loss-rate metric.
- **Prove:** the planted insider pattern in test data (one officer, identical GPS points, shared agent) raises a case; confirmed fraud updates the metric.
- **Notes:** How it works: `services/risk-svc/README.md`. Proven live through the gateway: one officer enrolled six people, five at exactly one point, all with one agent. The case named those five, and the one 11 cm away stayed out. Nothing about them was in the logs or in any database but the simulator's. `registry-svc` sends ids and findings only; whether two places are one point is answered inside `vault-svc` (`POST /places/same`), as names are (D29). **First choices, to be confirmed:** that endpoint, the weights, and the thresholds of 60 for a case and 50 for holding a payee, which a risk analyst can change for each programme. A live case stops pay only to those its signals point to. Of 14 planted bugs one was caught only after adding to a test. **Limits:** photos used twice wait for uploads, and odd hours for the devices' own times (both 3.7); a SIM swap is asked about when a number is registered, not again before paying; there is no page for cases before 3.8.

### ☑ 3.6 Uplifta Field app (offline)
- **Read:** `docs/spec/09-beneficiaries.md`, `docs/spec/11-brand.md`
- **Build:** `field-app` PWA: install, service worker, IndexedDB with WebCrypto encryption unlocked by PIN, wipe after failed attempts; assignments download; census and enrollment forms; consent capture; photo capture (compressed); sync status always visible; brand styling; English + Swahili.
- **Prove:** with the network off, an officer completes census and enrollment for several households; data survives an app restart; initial JS is under 300 KB gzipped; works in a low-end Android emulator profile.
- **Notes:** How it works: `apps/field-app/README.md`. Proven in a real browser, with the site itself taken away: three households counted, three people enrolled, one of them half before and half after the browser was closed. None of their data was readable anywhere on the disk. The JS is 127 KB gzipped. The low-end phone is Chrome's imitation (Galaxy S5, processor six times slower: 1.2 seconds to open), **not a real Android emulator or phone**. Sign-in was also checked with the real Keycloak. All ten planted bugs are caught. **First choices, to be confirmed:** a PIN of 6 to 12 digits, a wipe after ten wrong ones, a lock after five minutes, and photos that are never required. **Limits:** a saved record cannot be corrected on the phone yet; somebody who copies the phone's storage can try all six-digit PINs elsewhere; **the Swahili needs a native speaker's review [YOU]**, above all the consent statement. For 3.7: records are kept in the form the registry takes, with the phone's own time.

### ☑ 3.7 Two-way sync
- **Read:** `docs/spec/09-beneficiaries.md`
- **Build:** device registration and keys; signed, batched, resumable uploads with client UUIDs; chunked photo uploads; down-sync by per-device cursor (assignments, config, status of the officer's records); conflicts become review tasks; device revocation and quarantine.
- **Prove:** 200 households enrolled offline sync with no loss or duplicates; a sync cut halfway resumes cleanly; the same record edited on two devices creates a conflict task; a revoked device's records are quarantined.
- **Notes:** How it works: `services/registry-svc/README.md` (Sync) and `apps/field-app/README.md` (Sync). Proven with Field's own sync code, driven from Node against the real gateway, registry, vault-svc and Vault: 200 households and their enrollments taken down offline, the network cut after the registry had taken a batch in, then resumed. The result is exactly 200 beneficiaries and an empty outbox, and a sync after that changes nothing. One record changed on two phones of one officer becomes a conflict task for a verifier, and neither change is lost. A revoked phone's records are quarantined, and only a risk analyst may let them in. Also proven in a real browser: a record sent, then corrected and sent again. Files are kept by `vault-svc` (D31, ADR-0010); officers correct their own records until somebody verified them (D32). Both leftovers of 3.5 are done: risk-svc judges odd hours by the phone's clock, set right by how far it is off, and finds one photo used for two families by a hash that stays in the vault. **No planted-bug check was run for this step.** **First choices, to be confirmed:** at most three phones in use per officer; batches of ten; a photo counts as the same at 8 bits of 64 apart, with a score of 60. **Limits:** the feed waits for the oldest open transaction in the whole Postgres, so a long one in another service's database delays phones (never loses anything); the held tasks have no page before 3.8; the new Swahili needs the same native speaker's review as 3.6 **[YOU]**.

### ☑ 3.8 Admin modules: Registry and Verify
- **Read:** `docs/spec/02-product.md`, `docs/spec/09-beneficiaries.md`, `docs/spec/05-cross-cutting.md`, `docs/spec/11-brand.md`
- **Build:** Beneficiary Registry (search, profile with masked PII, reveal-with-reason, history), Verify (queues, dedup review side by side, back-check outcomes, fraud cases), Programmes (templates, target areas on a map, eligibility rules).
- **Prove:** Playwright through the KYB flow; every reveal is in the audit log.
- **Notes:** How it works: `apps/admin-web/README.md`, ADR-0011. Proven in a real browser against the real gateway, registry, vault-svc, Vault, risk-svc and audit-svc (only Keycloak is a stand-in): a verifier finds somebody by their whole ID number, reveals their name and ID with a reason, and verifies them. Each reveal and the search are on the audit trail, with neither the name nor the number in it, and nothing is left on the page after a reload. A field officer is offered only the name, a programme manager nothing, and the vault refuses a manager who asks past the app. A manager sees target areas drawn from their H3 cells and changes the rules with a reason. **Staff read personal data through gateway routes that keep nothing** (D33): no Idempotency-Key, no stored answer, `no-store`; verifiers and risk analysts may view photos and consent evidence, with a reason. **Search is by a whole national ID or mobile number** (D34), and is a route of that kind too, because a hash of a body holding only a nine-digit ID is easy to reverse. **Areas have no basemap** (D35): a map layer such as Google Maps would need an API key from the environment, a wider content policy, and would tell Google which areas staff look at, so it is a decision of its own. The 3.2 leftover is done: a caller can now reveal a phone number. History comes from the registry's own table, not from audit-svc, which only auditors may read. **No planted-bug check was run for this step.** **Limits:** the list has no area or officer filter yet; seeded people have no history before their first change, and no photos.

---

## Phase 4 — Close the loop

**Done when:** recon matches a day's statements and dashboards show live figures.

### ☑ 4.1 Reconciliation
- **Read:** `docs/spec/08-payouts.md`, `docs/spec/07-ledger.md`
- **Build:** `recon-svc`: statement ingest per rail (simulator-generated, plus statements built from sandbox callbacks); 3-way match (§8.5); exception cases with owner, SLA and audited resolution (ledger adjustment through approval); Pay → Reconciliation screen.
- **Prove:** seeded mismatches of each type are found; a clean day matches 100%; resolving an exception with an adjustment keeps the ledger balanced.
- **Notes:** How it works: `services/recon-svc/README.md`, ADR-0012 (D36–D39). **Proven:** a day with one of each mismatch, seeded, opens eight cases of the five kinds, each due in one working day where money may be lost and three otherwise; a clean day matches 3 of 3; matched again, no case opens twice. Against the real ledger, an adjustment approved by a second person moves the rail's float and the reserve by exactly its amount, and the ledger's own check finds every balance and entry right; in UGX it goes to the dollar reserve through `fx_clearing` at the ledger's rate. In a real browser, finance matches a day, finds a payment that is on no statement, takes the case, proposes a gain, and another person approves it: the M-Pesa float rises by KES 3,000. Eight planted bugs, from a self-approval to old news setting a payment back, are all caught. **The sides:** recon-svc keeps its own copy of payout-svc's and the ledger's events; `payout.transfer_changed` v3 carries every attempt, because a statement may name a failed attempt or two of one payment. **Sandbox statements** come from payout-svc, which keeps what the rails told it it paid (D39): not callbacks as they came, as D39 first said, since a callback may hold the account holder's name. **Who:** a case's owner explains it or, as a finance maker, proposes; a finance approver who is someone else approves, and the database refuses the same person too. **Also:** three CI flakes were fixed on the way: a race in payout-svc's sweeper test, the registry's once-only sync check under other suites' open transactions, and vault-svc's files test against a Vault slower than 3 s. **Limits:** rail fees are still not booked, since the statements carry none; holidays are not working-day exceptions; the demo seed has no mismatches yet, and the demo script's "recon runs" comes with Phase 5.

### ☑ 4.2 More rails
- **Read:** `docs/spec/08-payouts.md`
- **Build:** Airtel Africa adapter (Kenya, Uganda, Tanzania, Malawi); Vodacom M-Pesa Tanzania adapter; simulator-backed rails: TNM Mpamba (Malawi), Orange Money (Botswana), bank transfers (Kenya, Botswana).
- **Prove:** the shared contract test suite passes for every rail; each sandbox-backed rail completes one real sandbox payout.
- **Notes:** **Without Airtel's sandbox, by the owner's choice (2026-12-21):** we have no keys for it, so its four rails stay on the simulator, and `PAYOUT_SANDBOXES` refuses to name one. Its adapter is the one from 2.4, held to the simulator; its codes are still from memory and must be checked when the keys come (with 0.10). **Proven:** the shared contract suite passes for all eleven rails against the simulator, and on 2026-12-21 each sandbox rail made a real sandbox payout: M-Pesa in Kenya (Safaricom), MTN in Uganda, and M-Pesa in Tanzania (Vodacom, `npm run test:vodacom-payouts`). Mpamba, Orange Money and both banks were already simulated rails from 2.4. **Vodacom's sandbox disagreed with the adapter, written from memory, in four ways**, now fixed in the adapter and the simulator alike: our references go without dashes; a session key it does not know is HTTP 400, not 401; a status query has an id of its own, which the answer gives back; and two codes for our own mistakes are certain failures. Its status query answers every question "Invalid Use Case", so in the sandbox a payment whose answer was lost goes to manual review, never to a new attempt (§8.3). What it was seen to do: `docs/sandboxes.md`. **Also:** two of payout-svc's kill-switch tests failed once with recon-svc's suite running alongside, at a load average of 12. Neither failed again, alone (119 of 119) or alongside (140 of 140); the cause is not found. Two CI flakes were fixed on the way: suites that started together raced to create the same Kafka topic (test-utils' `createTopics`), and three connect-web journey steps waited one second for a field where every other step waits 30.

### ☐ 4.3 Beneficiary channel: USSD and SMS
- **Read:** `docs/spec/09-beneficiaries.md`, `docs/spec/02-product.md`
- **Build:** Africa's Talking USSD menu: check status, last payment, raise a grievance; grievance workflow (can freeze payouts; staff-misconduct reports go to a restricted queue); Admin grievance screens.
- **Prove:** in the Africa's Talking simulator, a beneficiary checks their last payment and files a grievance that appears in Admin and freezes their next payout.

### ☐ 4.4 Uplifta Insights
- **Read:** `docs/spec/10-insights.md`, `docs/spec/12-events.md`, `docs/spec/11-brand.md`
- **Build:** `insights-svc` read models from Kafka (rebuildable by replay); staff dashboards (§10); public impact page in Connect with small counts suppressed; donor "where my gift went" view.
- **Prove:** dashboards match ledger totals; dropping and replaying the read models gives the same numbers.

### ☐ 4.5 Operations dashboards
- **Read:** `docs/spec/13-targets.md`, `docs/spec/05-cross-cutting.md`
- **Build:** Grafana: payout success by rail, queue depth, DLQ size, saga state counts, recon match rate, error rates; alert rules.
- **Prove:** a chaos run shows up clearly on the dashboards and fires the right alerts.

---

## Phase 5 — Ship and show

**Done when:** `npm run aws:up` serves the demo and the demo script runs start to finish.

### ☐ 5.1 Demo seed
- **Read:** `docs/spec/15-demo.md`
- **Build:** `npm run seed:demo`: programmes "Kenya – Siaya pilot" and "Malawi – Emergency response", ~500 censused households, donors in several currencies, planted duplicates and one insider-fraud pattern.
- **Prove:** a fresh environment seeds in under 2 minutes and the demo script works on it.

### ☐ 5.2 AWS `demo` profile
- **Read:** `docs/spec/14-deployment.md`
- **Build:** Terraform for §14.2 demo profile: S3 + CloudFront for the three apps, one EC2 instance running the Compose stack behind Caddy, SSM parameters, one KMS key, S3 Object Lock bucket for audit anchors, AWS Budgets alerts at $5 and $10, auto-stop Lambda after 4 hours, "demo is asleep" page; `npm run aws:up` / `aws:down`.
- **Prove:** `aws:up` brings the demo online from stopped; `aws:down` stops it; the budget alerts exist; no NAT gateway, load balancer or unattached Elastic IP in the account. A batch of 100,000 completes within rail limits (§8.1 EGR-7, moved here from 2.11): `npm run test:chaos:large` on a bigger instance, started for it and stopped after. Estimate its time from a smaller batch first, because the auto-stop ends it after 4 hours.
- **[YOU]:** AWS account and credentials; approve the first `terraform apply`.

### ☐ 5.3 AWS `production-shape` profile
- **Read:** `docs/spec/14-deployment.md`
- **Build:** Terraform for ECS Fargate, RDS, MSK Serverless, Amazon MQ, ElastiCache, Cognito, Secrets Manager.
- **Prove:** `terraform validate` and `terraform plan` succeed. Apply only if the owner chooses, briefly, then destroy.

### ☐ 5.4 Deploy pipeline
- **Read:** `docs/spec/14-deployment.md`
- **Build:** GitHub Actions with OIDC to AWS: build images, push to ECR, upload web apps, update the EC2 stack.
- **Prove:** merging to `main` deploys to the demo profile.

### ☐ 5.5 Security pass
- **Read:** `docs/spec/05-cross-cutting.md`
- **Build:** `docs/threat-model.md` (STRIDE per service); ASVS L2 checklist with status; dependency and secret scans; review of all separation-of-duties tests; check that logs and events contain no PII.
- **Prove:** no high-severity findings left open without a written reason.

### ☐ 5.6 Docs and recording
- **Read:** `docs/spec/15-demo.md`, `docs/spec/14-deployment.md`
- **Build:** README with screenshots and a one-command start; `docs/architecture.md` with diagrams; ADRs up to date; runbooks (stuck batch, DLQ growth, recon exception, rotating keys); final `docs/demo-script.md`; a 5–10 minute recording.
- **Prove:** someone new can run the demo locally from the README alone.

---

## Progress log

Add a dated line when a step is finished or something important is learned.

| Date | Step | Note |
|---|---|---|
| 2026-12-14 | — | Spec (CLAUDE.md) and plan written. |
| 2026-12-14 | 0.9 (part) | Logo finished ahead of time: `logo/uplifta-logo-full.svg` and `logo/uplifta-logo.svg`, with text outlined in Plus Jakarta Sans. Droplet mark deleted. |
| 2026-12-14 | 0.1 (part) | Git repo created, `origin` set to `git@github.com:kenyansa/uplifta.git`; spec, plan and logo pushed. Switched from pnpm to npm (D15). No code yet. |
| 2026-12-14 | 0.1 | Scaffold done: npm workspaces + Turborepo, strict TS 6.0, ESLint + Prettier, Vitest projects, §17 folder skeleton. Install, lint, typecheck, test and build all pass. |
| 2026-12-14 | 0.2 | ADR-0001 to ADR-0005 written (service boundaries, Kafka + RabbitMQ, money, outbox/inbox, unknown outcome), with a test enforcing ADR structure. |
| 2026-12-14 | 0.3 | Local stack up: 13 containers healthy, one isolated DB + role per service, secrets generated into `.env`. WSL memory raised to 8 GB. |
| 2026-12-14 | 0.4 | `packages/money` done: currencies, strict parse/format, arithmetic, largest-remainder allocate, integer-ratio FX. Phase 0 "done when" now met (stack up + money tests pass); 0.5–0.11 remain. |
| 2026-12-14 | 0.5 | `packages/logger`: PII/secret redaction, JSON logger with trace ids, W3C propagation for HTTP/Kafka/AMQP, OTel SDK setup. |
| 2026-12-14 | 0.6 | `packages/contracts`: event envelope, UUIDv7, first three events, PII guard, JSON Schema export and version rules. |
| 2026-12-15 | 0.7 | `packages/db`, `outbox`, `inbox`, `test-utils`: transactions, migrations, ordered relay, process-once consumer with retries and DLQ. |
| 2026-12-15 | 0.8 | `packages/service` and `npm run new:service`: health/ready/metrics, Zod both ways, problem+json, tracing, graceful shutdown; logs shipped to Loki; Kafka topics provisioned. |
| 2026-12-15 | 0.9 | `packages/ui`: theme, fonts, logo, icons, nine components and the UI kit page, checked for WCAG AA in a real browser. |
| 2026-12-15 | 0.10 | Sandbox guide, key check and callback tunnel ready. Waiting for the provider accounts. |
| 2026-12-15 | 0.11 | CI on GitHub Actions: lint, typecheck, build, all tests, secret scan, dependency audit. |
| 2026-12-15 | 1.1 | `ledger-svc` created with the double-entry schema: balance, append-only and post-once rules enforced by Postgres, and a separate owner role. |
| 2026-12-15 | 1.2 | Ledger API: idempotent postings, reserve / settle / release, statements, fx rate snapshots, daily check of the books. |
| 2026-12-15 | 1.3 | `audit-svc` and `packages/audit-client`: hash-chained audit trail, verification that names the broken row, daily anchors. |
| 2026-12-15 | 1.4 | `packages/auth`, the Keycloak realm with a second factor for staff, and an access rule on every endpoint; the audit trail names the real caller. |
| 2026-12-15 | 1.5 | `api-gateway` and `packages/idempotency`: listed routes only, users checked at the edge and passed on in a signed context, rate limits, and each keyed request carried out once. |
| 2026-12-15 | 1.6 | `donation-svc` with PayPal: card gifts, monthly gifts, refunds and disputes, booked by the ledger from events. |
| 2026-12-16 | 1.7 | M-Pesa gifts in KES: one prompt per gift, a secret callback address for each, the status query when no callback comes, and no phone number stored. |
| 2026-12-16 | 1.8 | Gifts become programme money: each gift followed on its own, restricted ones allocated by themselves, the rest by finance, in US dollars at a recorded rate. |
| 2026-12-16 | 1.9 | Refunds by how far a gift has come: held by the ledger first, taken back from the programme, or reviewed by finance. |
| 2026-12-16 | 1.9 | `connect-web`, `signin-svc` and `notify-svc`: giving by card and M-Pesa, sign-in by emailed link, receipts, giving history and monthly gifts, tested in a real browser and with PayPal's real card fields. |
| 2026-12-16 | 1.10 | `risk-svc`: rules for how often a network, card, phone or address may try, card testing, large first gifts and a mock sanctions list; asked before any money is taken, and every decision audited. |
| 2026-12-16 | 2.1 | `vault-svc`: beneficiaries' data encrypted with a key per value, wrapped by Vault; lookups without decrypting; reading by field, role and country, always audited. The local Vault keeps its keys on disk (D25). |
| 2026-12-16 | 2.2 | `registry-svc`: programmes, cycles, and beneficiaries as tokens only; `npm run seed:demo` with a Kenyan and a Malawian programme. `npm test` takes one project at a time. |
| 2026-12-16 | 2.3 | `payout-svc`: batches from a cycle, screened, approved by one or two other people, and funded by the ledger. |
| 2026-12-17 | 2.4 | `packages/rails` and `rail-simulator`: one interface for eleven rails, an adapter for each API, and a simulator that loses answers and repeats callbacks on request. |
| 2026-12-17 | 2.5 | Payments are sent: attempts, a queue for each rail, a shared pace, callbacks, and kill switches for a programme, country or rail. |
| 2026-12-17 | 2.6 | Unknown outcomes: the rail is asked before anything is sent again, at most three attempts, and a review queue that two people end. |
| 2026-12-17 | 2.7 | M-Pesa payouts through Safaricom's real sandbox, and refunds of M-Pesa gifts. The sandbox corrected our status query. |
| 2026-12-17 | 2.8 | MTN payouts through its real sandbox, with every test outcome. Each attempt keeps the account that sent it, because no other may be asked about it. |
| 2026-12-17 | 2.9 | Outcomes are booked once in the ledger and batches end; beneficiaries get an SMS in Swahili or English, through Africa's Talking's real sandbox. |
| 2026-12-17 | 2.10 | `admin-web`: sign-in, a menu by role, Programmes, Pay and Trace. Two people pay a batch and follow it live, tested in a real browser; sign-in checked with the real Keycloak. |
| 2026-12-18 | 2.11 | The chaos suite: services and brokers die in the middle of batches, and nobody is paid twice or forgotten. Payments are booked together. The batch of 100,000 moved to 5.2; 3,000 were paid here. |
| 2026-12-18 | Milestone | First demo, from a gift of £50 to 30 paid beneficiaries, recorded by `npm run demo`. Phase 2 is done; all tests pass. |
| 2026-12-18 | 3.1 | Census, consent, enrollment and the lifecycle. Payout numbers come only from independent agents, who sign them; no member of staff can. |
| 2026-12-18 | 3.2 | Verification against a simulated ID register and the rail's own name, by somebody other than the enroller; independent calls to a random share and to everybody in doubt. |
| 2026-12-18 | 3.3 | Duplicates are found by ID, by number, around them and across the country, with names compared only inside the vault. A person decides. |
| 2026-12-18 | 3.4 | Eligibility rules as data, in versions that cannot be changed. Each decision says which rules held, and with which version. |
| 2026-12-18 | 3.5 | Fraud signals about officers and payees open cases, which people investigate and decide. What was paid to confirmed fraud is measured against the half-percent target. |
| 2026-12-18 | 3.6 | `field-app`: census, enrollment, consent and photos without a network, encrypted on the phone behind a PIN, in English and Swahili. |
| 2026-12-21 | 3.7 | Two-way sync: phones sign what they send, a cut sync resumes without loss or duplicates, conflicting corrections and revoked phones' records are held for people, and files are kept by the vault. |
| 2026-12-21 | 3.8 | Admin's Registry and Verify: search by a whole ID or phone, reveals with a reason through routes that keep nothing, verification, call-backs, held records, duplicates side by side and fraud cases; programmes' areas as H3 cells, rules and templates. |
| 2026-12-21 | Milestone | Phase 3 is done: a household enrolled on a phone without a network syncs, is looked for among the others, is verified, called, found eligible and approved, each by somebody else, and is paid in a batch (`apps/admin-web/test/journey.test.ts`). The full `npm test` had three failures on a busy machine (Kafka not reachable once, a button not there within 30 s, a sync told to try again later); the first two passed when run again, and the third test now syncs again, as a phone does. |
| 2026-12-21 | 4.1 | Reconciliation: each night every provider's statement is held against recon-svc's own copy of our payments and the ledger; five kinds of exception become cases for finance, settled with a reason or by an adjustment that a second person approves and the ledger posts. Pay → Reconciliation in Admin. |
| 2026-12-21 | 4.2 | M-Pesa in Tanzania pays through Vodacom's real sandbox, and every rail passes the shared contract suite; Airtel stays on the simulator until its sandbox keys come. |
