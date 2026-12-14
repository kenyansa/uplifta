# ADR-0001: Split the backend into services only on trust and failure boundaries

- **Status:** Accepted
- **Date:** 2026-12-14
- **Spec:** CLAUDE.md §1, §2, §3 (D9)

## Context

Uplifta takes donations from card gateways, keeps a double-entry ledger, holds beneficiary personal data, and pays out over mobile-money and bank rails in five countries. These parts have very different risk profiles:

- **Different failure behaviour.** Telco APIs are slow and flaky; they time out, send callbacks late, twice or never. Card gateways are fast and reliable. If a mobile-money outage backs up payout retries, donations must keep working.
- **Different trust levels.** The code that calls M-Pesa needs a beneficiary's phone number at the moment of dispatch. It must not be able to read national IDs in bulk. In real programmes, insider fraud followed exactly this kind of overly broad access (§1).
- **Different rates of change.** Risk rules change weekly; the ledger should almost never change.
- **One source of money truth.** Only one component may write ledger entries, so the books cannot be changed from the side.

The UI is one platform with role-based modules (D9). This ADR is only about the backend.

The time budget is 1–2 weeks (D2), so every boundary must pay for itself.

## Decision

1. **The rule for a boundary.** A new service is created only when it has a named **trust boundary** (it holds data or credentials others must not have) or **failure boundary** (its outages or backlogs must not spread). Anything else is a module inside an existing service.
2. **The services** (CLAUDE.md §3): `api-gateway`, `donation-svc`, `ledger-svc`, `risk-svc`, `payout-svc`, `registry-svc`, `vault-svc`, `recon-svc`, `audit-svc`, `notify-svc`, `insights-svc`, and `rail-simulator` (test infrastructure, not production).
3. **Not split:** FX rates live in `ledger-svc`; programme configuration and eligibility rules live in `registry-svc`. They have no boundary of their own.
4. **Database per service.** Each service owns its own Postgres database and DB role. Locally that is one Postgres instance with a separate database and role per service; the role can reach only its own database. **No cross-service joins or reads.**
5. **How services talk.** Synchronous HTTP (through internal endpoints, authenticated with short-lived service JWTs) for queries that need an answer now. Events on Kafka for state changes (ADR-0002, ADR-0004). No service reaches into another's tables.
6. **One repo, one command.** All services live in one npm workspace monorepo and start with one `docker compose up`, so the split costs little in day-to-day work.

## Consequences

**Easier**

- A rail outage fills `payout-svc`'s queues; donations, the ledger and the registry keep working.
- Least privilege is enforced by the database and the network, not only by code review: `payout-svc` holds tokens, not PII, and can detokenise only a phone number or account number, only at dispatch, through `vault-svc`, with an audit record (§5.5).
- `ledger-svc` has the smallest surface and the strictest DB grants; reviewing changes to the money truth means reviewing one service.
- `risk-svc` can fail closed for payouts without taking down donations.
- The boundaries match how a real direct-cash organisation separates teams and duties, which makes the design easier to explain in a pitch.

**Harder, and what we must do about it**

- No database transaction spans two services. State changes across services need the transactional outbox and idempotent consumers (ADR-0004), and the payout flow needs a saga with explicit compensation (CLAUDE.md §8.2, ADR-0005).
- Read models (Insights, dashboards) are eventually consistent; screens must show "as of" times where it matters.
- Some data is copied between services (e.g. programme IDs and names in `payout-svc`). Copies are updated only from events, and the owning service stays the source of truth.
- More moving parts locally. Mitigated by the shared service template (PLAN 0.8), one Compose file and Turborepo.
- Debugging crosses processes, so distributed tracing with a `trace_id` in HTTP, Kafka and AMQP headers is required from the start (§5.6, PLAN 0.5).
- On AWS, the cheap `demo` profile runs all services on one instance (§14.2). That gives up the process-isolation benefit in the demo; the boundaries are still kept in code, DB roles and network rules, and the `production-shape` profile runs them as separate ECS tasks.

## Alternatives considered

- **Modular monolith (one process, one database, schemas per module).** Fastest to build and easiest to run. Rejected because the main risks here are blast radius and least privilege: in one process, the module that calls telcos shares memory, credentials and the encryption keys with the module that holds national IDs, and a stuck payout retry loop competes with donation requests for the same event loop and connection pool. Separate DB schemas and roles would help with data access but not with keys in memory or shared failure.
- **Fine-grained microservices (one per module, e.g. separate FX, eligibility, programme-config and grievance services).** Rejected because these have no trust or failure boundary of their own. Each extra service adds network calls, deployment and consistency work for no safety gain, and would not fit the time budget.
- **Services sharing one database.** Rejected. Cross-service joins couple schemas so no service can change on its own, and a shared database means a shared set of credentials, which undoes least privilege. Locally we still use one Postgres _instance_ for convenience, but with separate databases and roles.
- **Separate front-end products per module.** Rejected by D9: the brand is one platform with role-based modules, so there are three apps (`connect-web`, `admin-web`, `field-app`), split by audience and device, not by backend service.
