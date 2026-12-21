> Part of the Uplifta spec. [CLAUDE.md](../../CLAUDE.md) holds the always-on rules and the index. Section numbers never change.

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
- **AuthZ:** RBAC + attribute checks (country, programme). Roles: `donor`, `field_officer`, `verifier`, `programme_manager`, `finance_maker`, `finance_approver`, `risk_analyst`, `auditor` (read-only), `admin`, `integrity_officer` (allegations against staff only, D41).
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
  - **Similar people** are found and compared inside `vault-svc` (ADR-0009). Its lookups for names always include a birth date, no two stored ones are equal, and whose they are is encrypted. Only tokens and scores leave it.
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
