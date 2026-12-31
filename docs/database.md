# Database

Every table in Uplifta, with its columns, primary keys (PK), foreign keys (FK) and relations.

**Each service has its own PostgreSQL 16 database, and no service reads another's** ([ADR-0001](adr/0001-service-boundaries.md)). So a foreign key only ever points inside one database. An id that belongs to another service is kept as a plain value, and is listed under [Relations between services](#relations-between-services).

The keys, types and allowed values here were read from databases built by the migrations in `services/*/migrations` and `packages/{outbox,inbox,idempotency}/migrations`. The migrations are the source of truth: change this file with them.

## How to read it

- **PK**: part of the primary key. **FK**: a foreign key that the database enforces. **UQ**: unique on its own.
- **ref**: names a row elsewhere, but the database does not enforce it, because the row is in another service's database or may arrive later.
- **Allowed values** come from a `CHECK` on that column. Rules over several columns, triggers and ordinary indexes are in the migrations.
- Amounts are `bigint` minor units with a currency beside them ([ADR-0003](adr/0003-money-as-integer-minor-units.md)).
- In the diagrams, `||--o{` is one to many, `||--o|` is one to at most one, and `|o` means the link may be empty. They show only tables that have a foreign key, and only their key columns.

## The databases

| Service                             | Database         | Own tables | Foreign keys | Shared tables                                 |
| ----------------------------------- | ---------------- | ---------- | ------------ | --------------------------------------------- |
| [`api-gateway`](#api-gateway)       | `api_gateway`    | 1          | 0            | none                                          |
| [`donation-svc`](#donation-svc)     | `donation_svc`   | 7          | 7            | `outbox`                                      |
| [`ledger-svc`](#ledger-svc)         | `ledger_svc`     | 11         | 13           | `outbox`, `inbox`, `inbox_aggregate_versions` |
| [`risk-svc`](#risk-svc)             | `risk_svc`       | 12         | 4            | `outbox`, `inbox`, `inbox_aggregate_versions` |
| [`payout-svc`](#payout-svc)         | `payout_svc`     | 7          | 4            | `outbox`                                      |
| [`registry-svc`](#registry-svc)     | `registry_svc`   | 23         | 27           | `outbox`                                      |
| [`vault-svc`](#vault-svc)           | `vault_svc`      | 5          | 2            | `outbox`                                      |
| [`recon-svc`](#recon-svc)           | `recon_svc`      | 8          | 3            | `outbox`, `inbox`, `inbox_aggregate_versions` |
| [`audit-svc`](#audit-svc)           | `audit_svc`      | 1          | 0            | `inbox`, `inbox_aggregate_versions`           |
| [`notify-svc`](#notify-svc)         | `notify_svc`     | 2          | 0            | `inbox`, `inbox_aggregate_versions`           |
| [`insights-svc`](#insights-svc)     | `insights_svc`   | 12         | 0            | `inbox`, `inbox_aggregate_versions`           |
| [`signin-svc`](#signin-svc)         | `signin_svc`     | 4          | 2            | `outbox`                                      |
| [`rail-simulator`](#rail-simulator) | `rail_simulator` | 6          | 0            | `outbox`                                      |

In all: 120 tables and 62 foreign keys. Not counted:

- **`pgmigrations_*`**, in every database: which migrations have run.
- **The `keycloak` database**, for staff accounts. Keycloak makes and owns its tables.
- **The field app's store on the phone** (IndexedDB, `apps/field-app/src/safe.ts`): `device` (key `id`) holds the wrapped key, and `sealed` (key `key`) holds every record, encrypted.

## Relations between services

These ids travel in events and API calls. No database enforces them.

| Belongs to                               | Kept by                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| donation-svc `donations.id`              | ledger-svc `gifts.donation_id`<br>risk-svc `screenings.donation_id`<br>notify-svc `emails.donation_id`<br>insights-svc `gifts.donation_id`                                                                                                                                                                                                                                                                                                   |
| donation-svc `refunds.id`                | ledger-svc `refund_holds.id`<br>ledger-svc `allocation_reversals.refund_id`<br>insights-svc `allocation_reversals.refund_id`                                                                                                                                                                                                                                                                                                                 |
| donation-svc `screenings.id`             | risk-svc `screenings.id`                                                                                                                                                                                                                                                                                                                                                                                                                     |
| donation-svc `donors.id`                 | risk-svc `screenings.donor_id`<br>insights-svc `gifts.donor_id`                                                                                                                                                                                                                                                                                                                                                                              |
| ledger-svc `fx_rates.id`                 | payout-svc `payout_batches.fx_rate_id`                                                                                                                                                                                                                                                                                                                                                                                                       |
| ledger-svc `journal_entries.id`          | recon-svc `ledger_closings.entry_id`<br>recon-svc `recon_adjustments.entry_id`                                                                                                                                                                                                                                                                                                                                                               |
| ledger-svc `accounts.code`               | insights-svc `ledger_flows.account_code`                                                                                                                                                                                                                                                                                                                                                                                                     |
| ledger-svc `allocations.id`              | insights-svc `gift_allocations.allocation_id`                                                                                                                                                                                                                                                                                                                                                                                                |
| risk-svc `fraud_cases.id`                | insights-svc `fraud_cases.case_id`                                                                                                                                                                                                                                                                                                                                                                                                           |
| payout-svc `payout_batches.id`           | risk-svc `payout_screenings.batch_id`<br>recon-svc `payments.batch_id`                                                                                                                                                                                                                                                                                                                                                                       |
| payout-svc `transfers.id`                | risk-svc `payout_holds.transfer_id`<br>risk-svc `payments.transfer_id`<br>recon-svc `payments.transfer_id`<br>notify-svc `sms.transfer_id`<br>insights-svc `transfers.transfer_id`                                                                                                                                                                                                                                                           |
| payout-svc `transfer_attempts.id`        | recon-svc `payment_attempts.attempt_id`                                                                                                                                                                                                                                                                                                                                                                                                      |
| payout-svc `transfer_attempts.reference` | recon-svc `payment_attempts.reference`<br>rail-simulator `payments.reference`                                                                                                                                                                                                                                                                                                                                                                |
| registry-svc `programmes.id`             | ledger-svc `programmes.id`<br>ledger-svc `gifts.programme_id`<br>risk-svc `payout_screenings.programme_id`<br>risk-svc `enrollments.programme_id`<br>risk-svc `payout_numbers.programme_id`<br>risk-svc `payments.programme_id`<br>risk-svc `risk_thresholds.programme_id`<br>risk-svc `fraud_cases.programme_id`<br>payout-svc `payout_batches.programme_id`<br>recon-svc `payments.programme_id`<br>insights-svc `programmes.programme_id` |
| registry-svc `beneficiaries.id`          | risk-svc `payout_holds.beneficiary_id`<br>risk-svc `enrollments.beneficiary_id`<br>risk-svc `payout_numbers.beneficiary_id`<br>risk-svc `payments.beneficiary_id`<br>risk-svc `fraud_case_people.beneficiary_id`<br>risk-svc `photos.beneficiary_id`<br>payout-svc `transfers.beneficiary_id`<br>notify-svc `sms.beneficiary_id`<br>insights-svc `beneficiaries.beneficiary_id`                                                              |
| registry-svc `payout_instruments.id`     | risk-svc `payout_numbers.instrument_id`<br>payout-svc `transfers.instrument_id`                                                                                                                                                                                                                                                                                                                                                              |
| registry-svc `agents.id`                 | risk-svc `payout_numbers.agent_id`                                                                                                                                                                                                                                                                                                                                                                                                           |
| registry-svc `programme_cycles.id`       | payout-svc `payout_batches.cycle_id`                                                                                                                                                                                                                                                                                                                                                                                                         |
| vault-svc `tokens.token`                 | payout-svc `transfers.number_token`<br>registry-svc `beneficiaries.full_name_token`<br>registry-svc `beneficiaries.national_id_token`<br>registry-svc `beneficiaries.date_of_birth_token`<br>registry-svc `beneficiaries.enrolled_location_token`<br>registry-svc `payout_instruments.number_token`<br>registry-svc `households.location_token`<br>registry-svc `grievances.words_token`                                                     |
| vault-svc `files.token`                  | registry-svc `consents.evidence_token`<br>registry-svc `record_revisions.payload_token`<br>registry-svc `field_files.token`<br>registry-svc `beneficiary_photos.token`                                                                                                                                                                                                                                                                       |
| recon-svc `recon_cases.id`               | insights-svc `recon_cases.case_id`                                                                                                                                                                                                                                                                                                                                                                                                           |
| signin-svc `accounts.id`                 | donation-svc `donors.subject`                                                                                                                                                                                                                                                                                                                                                                                                                |

A few columns name different things depending on another column: `journal_entries.source_id`, `audit_events.target_id`, `fraud_cases.subject_id`, `payout_stops.subject`, `sync_feed.subject` and `emails.about`. Each is explained at its table.

## Shared tables

Services that publish events have an `outbox`, and services that consume them have an `inbox` ([ADR-0004](adr/0004-transactional-outbox-and-inbox.md)). Each has its own copy, with the same columns. They have no foreign keys.

### outbox

Events written in the same transaction as the change they describe, until the relay has published them.

| Column         | Type              | Null | Key    | Allowed values |
| -------------- | ----------------- | ---- | ------ | -------------- |
| `seq`          | bigint (identity) | no   | **PK** |                |
| `event_id`     | uuid              | no   | UQ     |                |
| `topic`        | text              | no   |        |                |
| `message_key`  | text              | no   |        |                |
| `event_type`   | text              | no   |        |                |
| `payload`      | jsonb             | no   |        |                |
| `headers`      | jsonb             | no   |        |                |
| `created_at`   | timestamptz       | no   |        |                |
| `published_at` | timestamptz       | yes  |        |                |
| `attempts`     | integer           | no   |        |                |
| `last_error`   | text              | yes  |        |                |

### inbox

Messages a consumer has handled, so that one delivered twice is handled once.

| Column              | Type        | Null | Key    | Allowed values       |
| ------------------- | ----------- | ---- | ------ | -------------------- |
| `consumer`          | text        | no   | **PK** |                      |
| `message_id`        | uuid        | no   | **PK** |                      |
| `event_type`        | text        | no   |        |                      |
| `aggregate_id`      | text        | no   |        |                      |
| `aggregate_version` | bigint      | no   |        |                      |
| `status`            | text        | no   |        | `processed`, `stale` |
| `topic`             | text        | no   |        |                      |
| `kafka_partition`   | integer     | no   |        |                      |
| `kafka_offset`      | bigint      | no   |        |                      |
| `processed_at`      | timestamptz | no   |        |                      |

- Primary key: (`consumer`, `message_id`).

### inbox_aggregate_versions

The last version applied for each aggregate, so that an old event is not applied over a newer one.

| Column         | Type   | Null | Key    | Allowed values |
| -------------- | ------ | ---- | ------ | -------------- |
| `consumer`     | text   | no   | **PK** |                |
| `topic`        | text   | no   | **PK** |                |
| `aggregate_id` | text   | no   | **PK** |                |
| `version`      | bigint | no   |        |                |

- Primary key: (`consumer`, `topic`, `aggregate_id`).

## api-gateway

Remembers public requests so that a repeated one is not carried out twice (§5.2).

### api-gateway: idempotency_keys

One request, by who sent it and the key they chose. The key is kept as a hash and the response encrypted, so nothing here can be read without the key.

| Column         | Type        | Null | Key    | Allowed values |
| -------------- | ----------- | ---- | ------ | -------------- |
| `principal`    | text        | no   | **PK** |                |
| `key_hash`     | bytea       | no   | **PK** |                |
| `request_hash` | bytea       | no   |        |                |
| `attempt`      | uuid        | no   |        |                |
| `locked_until` | timestamptz | no   |        |                |
| `response`     | bytea       | yes  |        |                |
| `created_at`   | timestamptz | no   |        |                |

- Primary key: (`principal`, `key_hash`).

## donation-svc

Gifts, from the donor's first click to the last refund (§6). No card numbers: only the brand, the last four digits and the gateway's token.

Also has [`outbox`](#outbox).

```mermaid
erDiagram
  donors ||--o{ monthly_gifts : "donor_id"
  donors ||--o{ donations : "donor_id"
  monthly_gifts |o--o{ donations : "monthly_gift_id"
  donations ||--o{ refunds : "donation_id"
  donations ||--o{ disputes : "donation_id"
  donations ||--o{ refund_requests : "donation_id"
  donations ||--o{ screenings : "donation_id"
  donors {
    uuid id PK
  }
  monthly_gifts {
    uuid id PK
    uuid donor_id FK
  }
  donations {
    uuid id PK
    uuid donor_id FK
    uuid monthly_gift_id FK
  }
  refunds {
    uuid id PK
    uuid donation_id FK
  }
  disputes {
    uuid id PK
    uuid donation_id FK
  }
  refund_requests {
    uuid id PK
    uuid donation_id FK
  }
  screenings {
    uuid id PK
    uuid donation_id FK
  }
```

### donation-svc: donors

Who gives. A guest has no `subject`, and a row for each gift.

| Column       | Type        | Null | Key                                  | Allowed values |
| ------------ | ----------- | ---- | ------------------------------------ | -------------- |
| `id`         | uuid        | no   | **PK**                               |                |
| `subject`    | text        | yes  | UQ<br>ref → signin-svc `accounts.id` |                |
| `created_at` | timestamptz | no   |                                      |                |

### donation-svc: monthly_gifts

A standing monthly gift, with the month being collected and when to charge next.

| Column          | Type        | Null | Key                  | Allowed values                 |
| --------------- | ----------- | ---- | -------------------- | ------------------------------ |
| `id`            | uuid        | no   | **PK**               |                                |
| `donor_id`      | uuid        | no   | **FK** → `donors.id` |                                |
| `amount`        | bigint      | no   |                      |                                |
| `currency`      | text        | no   |                      |                                |
| `restriction`   | jsonb       | no   |                      |                                |
| `gateway`       | text        | no   |                      |                                |
| `status`        | text        | no   |                      | `active`, `lapsed`, `canceled` |
| `card_token`    | text        | yes  |                      |                                |
| `card_brand`    | text        | yes  |                      |                                |
| `card_last4`    | text        | yes  |                      |                                |
| `started_on`    | date        | no   |                      |                                |
| `period`        | date        | no   |                      |                                |
| `attempt`       | integer     | no   |                      |                                |
| `charge_on`     | date        | yes  |                      |                                |
| `version`       | integer     | no   |                      |                                |
| `created_at`    | timestamptz | no   |                      |                                |
| `receipt_email` | text        | yes  |                      |                                |

### donation-svc: donations

One gift. A month of a monthly gift is a donation of its own.

| Column            | Type        | Null | Key                         | Allowed values                                                                                                          |
| ----------------- | ----------- | ---- | --------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `id`              | uuid        | no   | **PK**                      |                                                                                                                         |
| `donor_id`        | uuid        | no   | **FK** → `donors.id`        |                                                                                                                         |
| `amount`          | bigint      | no   |                             |                                                                                                                         |
| `currency`        | text        | no   |                             |                                                                                                                         |
| `schedule`        | text        | no   |                             | `one_off`, `monthly`                                                                                                    |
| `restriction`     | jsonb       | no   |                             |                                                                                                                         |
| `gateway`         | text        | no   |                             |                                                                                                                         |
| `status`          | text        | no   |                             | `created`, `requires_action`, `processing`, `succeeded`, `failed`, `canceled`, `refund_pending`, `refunded`, `disputed` |
| `gateway_order`   | text        | yes  |                             |                                                                                                                         |
| `gateway_payment` | text        | yes  |                             |                                                                                                                         |
| `failure_code`    | text        | yes  |                             |                                                                                                                         |
| `card_brand`      | text        | yes  |                             |                                                                                                                         |
| `card_last4`      | text        | yes  |                             |                                                                                                                         |
| `receipt_number`  | text        | yes  | UQ                          |                                                                                                                         |
| `monthly_gift_id` | uuid        | yes  | **FK** → `monthly_gifts.id` |                                                                                                                         |
| `period`          | date        | yes  |                             |                                                                                                                         |
| `request_key`     | text        | yes  | UQ                          |                                                                                                                         |
| `request_hash`    | text        | yes  |                             |                                                                                                                         |
| `version`         | integer     | no   |                             |                                                                                                                         |
| `check_after`     | timestamptz | yes  |                             |                                                                                                                         |
| `checks`          | integer     | no   |                             |                                                                                                                         |
| `created_at`      | timestamptz | no   |                             |                                                                                                                         |
| `succeeded_at`    | timestamptz | yes  |                             |                                                                                                                         |
| `gateway_receipt` | text        | yes  |                             |                                                                                                                         |
| `receipt_email`   | text        | yes  |                             |                                                                                                                         |

- Unique: (`gateway`, `gateway_order`).
- Unique: (`gateway`, `gateway_payment`).
- Unique: (`gateway`, `gateway_receipt`).
- Unique: `(monthly_gift_id, period)` where `status NOT IN ('failed', 'canceled')`.

### donation-svc: refunds

Money going back to a donor. `held` says the ledger has set it aside; only then is the gateway asked (ADR-0007). `reversed` is what it took out of the books.

| Column              | Type        | Null | Key                     | Allowed values                     |
| ------------------- | ----------- | ---- | ----------------------- | ---------------------------------- |
| `id`                | uuid        | no   | **PK**                  |                                    |
| `donation_id`       | uuid        | no   | **FK** → `donations.id` |                                    |
| `amount`            | bigint      | no   |                         |                                    |
| `reversed`          | bigint      | no   |                         |                                    |
| `status`            | text        | no   |                         | `requested`, `completed`, `failed` |
| `gateway`           | text        | no   |                         |                                    |
| `gateway_reference` | text        | yes  |                         |                                    |
| `requested_by`      | text        | yes  |                         |                                    |
| `reason`            | text        | yes  |                         |                                    |
| `check_after`       | timestamptz | yes  |                         |                                    |
| `checks`            | integer     | no   |                         |                                    |
| `created_at`        | timestamptz | no   |                         |                                    |
| `held`              | boolean     | no   |                         |                                    |
| `failure_code`      | text        | yes  |                         |                                    |
| `coverage_source`   | text        | yes  |                         | `general_reserve`                  |

- Unique: (`gateway`, `gateway_reference`).
- Unique: `(donation_id)` where `status = 'requested'`.

### donation-svc: disputes

A payment the donor contests at their bank or PayPal.

| Column              | Type        | Null | Key                     | Allowed values        |
| ------------------- | ----------- | ---- | ----------------------- | --------------------- |
| `id`                | uuid        | no   | **PK**                  |                       |
| `donation_id`       | uuid        | no   | **FK** → `donations.id` |                       |
| `amount`            | bigint      | no   |                         |                       |
| `reversed`          | bigint      | no   |                         |                       |
| `status`            | text        | no   |                         | `open`, `won`, `lost` |
| `gateway`           | text        | no   |                         |                       |
| `gateway_reference` | text        | no   |                         |                       |
| `created_at`        | timestamptz | no   |                         |                       |

- Unique: (`gateway`, `gateway_reference`).

### donation-svc: refund_requests

A refund that a person has to decide about, because the money is already used or the window has passed.

| Column            | Type        | Null | Key                     | Allowed values                                 |
| ----------------- | ----------- | ---- | ----------------------- | ---------------------------------------------- |
| `id`              | uuid        | no   | **PK**                  |                                                |
| `donation_id`     | uuid        | no   | **FK** → `donations.id` |                                                |
| `status`          | text        | no   |                         | `pending_admin_review`, `approved`, `declined` |
| `cause`           | text        | no   |                         | `disbursed`, `window_passed`, `method`         |
| `reallocate_to`   | jsonb       | yes  |                         |                                                |
| `requested_by`    | text        | no   |                         |                                                |
| `decided_by`      | text        | yes  |                         |                                                |
| `decision_reason` | text        | yes  |                         |                                                |
| `created_at`      | timestamptz | no   |                         |                                                |
| `decided_at`      | timestamptz | yes  |                         |                                                |

- Unique: `(donation_id)` where `status = 'pending_admin_review'`.

### donation-svc: screenings

What we asked `risk-svc` about a gift. Written before asking, so a lost answer is asked for again under the same id.

| Column        | Type        | Null | Key                     | Allowed values             |
| ------------- | ----------- | ---- | ----------------------- | -------------------------- |
| `id`          | uuid        | no   | **PK**                  |                            |
| `donation_id` | uuid        | no   | **FK** → `donations.id` |                            |
| `stage`       | text        | no   |                         | `gift`, `payment`          |
| `network`     | text        | yes  |                         |                            |
| `email`       | text        | yes  |                         |                            |
| `instrument`  | text        | yes  |                         |                            |
| `outcome`     | text        | yes  |                         | `allow`, `verify`, `block` |
| `check_after` | timestamptz | yes  |                         |                            |
| `checks`      | integer     | no   |                         |                            |
| `created_at`  | timestamptz | no   |                         |                            |

## ledger-svc

The books: double-entry and append-only (§7). Owned by `ledger_svc_owner`; the service signs in as `ledger_svc`, which has only the privileges it needs.

Also has [`outbox`](#outbox), [`inbox`](#inbox) and [`inbox_aggregate_versions`](#inbox_aggregate_versions).

```mermaid
erDiagram
  accounts ||--o{ account_balances : "account_code, may_overdraw"
  fx_rates |o--o{ journal_entries : "fx_rate_id"
  journal_entries ||--o{ journal_lines : "entry_id"
  account_balances ||--o{ journal_lines : "account_code, currency"
  programmes ||--o{ allocations : "programme_id"
  fx_rates |o--o{ allocations : "fx_rate_id"
  journal_entries ||--o{ gift_movements : "entry_id"
  gifts ||--o{ gift_movements : "donation_id"
  allocations |o--o{ gift_movements : "allocation_id"
  gifts ||--o{ refund_holds : "donation_id"
  allocations ||--o{ allocation_reversals : "allocation_id"
  gifts ||--o{ allocation_reversals : "donation_id"
  journal_entries ||--o| allocation_reversals : "entry_id"
  accounts {
    text code PK
  }
  account_balances {
    text account_code PK, FK
    currency_code currency PK
    boolean may_overdraw FK
  }
  fx_rates {
    text id PK
  }
  journal_entries {
    uuid id PK
    text fx_rate_id FK
  }
  journal_lines {
    uuid entry_id PK, FK
    integer line_no PK
    text account_code FK
    currency_code currency FK
  }
  programmes {
    uuid id PK
  }
  gifts {
    uuid donation_id PK
  }
  allocations {
    uuid id PK
    uuid programme_id FK
    text fx_rate_id FK
  }
  gift_movements {
    uuid entry_id PK, FK
    uuid donation_id PK, FK
    uuid allocation_id FK
  }
  refund_holds {
    uuid id PK
    uuid donation_id FK
  }
  allocation_reversals {
    uuid allocation_id PK, FK
    uuid donation_id PK, FK
    uuid entry_id FK
  }
```

### ledger-svc: accounts

An account of the ledger, such as `gateway_receivable:GBP`. Append-only.

| Column         | Type             | Null | Key    | Allowed values                                      |
| -------------- | ---------------- | ---- | ------ | --------------------------------------------------- |
| `code`         | text             | no   | **PK** |                                                     |
| `type`         | text             | no   |        | `asset`, `liability`, `equity`, `income`, `expense` |
| `normal_side`  | text (generated) | no   |        |                                                     |
| `may_overdraw` | boolean          | no   |        |                                                     |
| `created_at`   | timestamptz      | no   |        |                                                     |

- Unique: (`code`, `may_overdraw`).

### ledger-svc: account_balances

One row for each account and currency, locked before money is spent. A cache: the truth is the sum of the lines.

| Column         | Type          | Null | Key                                | Allowed values |
| -------------- | ------------- | ---- | ---------------------------------- | -------------- |
| `account_code` | text          | no   | **PK**<br>**FK** → `accounts.code` |                |
| `currency`     | currency_code | no   | **PK**                             |                |
| `may_overdraw` | boolean       | no   | **FK** → `accounts.may_overdraw`   |                |
| `balance`      | bigint        | no   |                                    |                |
| `updated_at`   | timestamptz   | no   |                                    |                |

- Primary key: (`account_code`, `currency`).
- Composite foreign key: (`account_code`, `may_overdraw`) → `accounts` (`code`, `may_overdraw`).

### ledger-svc: fx_rates

A snapshot of an exchange rate, as an exact ratio. Append-only.

| Column          | Type          | Null | Key    | Allowed values |
| --------------- | ------------- | ---- | ------ | -------------- |
| `id`            | text          | no   | **PK** |                |
| `from_currency` | currency_code | no   |        |                |
| `to_currency`   | currency_code | no   |        |                |
| `numerator`     | bigint        | no   |        |                |
| `denominator`   | bigint        | no   |        |                |
| `source`        | text          | no   |        |                |
| `as_of`         | timestamptz   | no   |        |                |
| `created_at`    | timestamptz   | no   |        |                |

### ledger-svc: journal_entries

One posting. (`source_type`, `source_id`) names what caused it, for example a donation, a batch or a payout attempt. Append-only.

| Column         | Type        | Null | Key                    | Allowed values |
| -------------- | ----------- | ---- | ---------------------- | -------------- |
| `id`           | uuid        | no   | **PK**                 |                |
| `source_type`  | text        | no   |                        |                |
| `source_id`    | text        | no   |                        |                |
| `posting_kind` | text        | no   |                        |                |
| `fx_rate_id`   | text        | yes  | **FK** → `fx_rates.id` |                |
| `posted_at`    | timestamptz | no   |                        |                |
| `posted_xact`  | xid8        | no   |                        |                |

- Unique: (`source_type`, `source_id`, `posting_kind`).

### ledger-svc: journal_lines

A debit or credit of an entry. Append-only.

| Column         | Type          | Null | Key                                      | Allowed values    |
| -------------- | ------------- | ---- | ---------------------------------------- | ----------------- |
| `entry_id`     | uuid          | no   | **PK**<br>**FK** → `journal_entries.id`  |                   |
| `line_no`      | integer       | no   | **PK**                                   |                   |
| `account_code` | text          | no   | **FK** → `account_balances.account_code` |                   |
| `currency`     | currency_code | no   | **FK** → `account_balances.currency`     |                   |
| `side`         | text          | no   |                                          | `debit`, `credit` |
| `amount`       | bigint        | no   |                                          |                   |

- Primary key: (`entry_id`, `line_no`).
- Composite foreign key: (`account_code`, `currency`) → `account_balances` (`account_code`, `currency`).

### ledger-svc: programmes

What the books need to know of a programme; the registry owns the rest. Append-only.

| Column       | Type        | Null | Key                                          | Allowed values               |
| ------------ | ----------- | ---- | -------------------------------------------- | ---------------------------- |
| `id`         | uuid        | no   | **PK**<br>ref → registry-svc `programmes.id` |                              |
| `country`    | text        | no   |                                              | `KE`, `UG`, `TZ`, `MW`, `BW` |
| `created_at` | timestamptz | no   |                                              |                              |

### ledger-svc: gifts

What is left of each gift, and where the donor allows it to go. `available` and `allocated` are a cache of `gift_movements`.

| Column         | Type          | Null | Key                                         | Allowed values               |
| -------------- | ------------- | ---- | ------------------------------------------- | ---------------------------- |
| `donation_id`  | uuid          | no   | **PK**<br>ref → donation-svc `donations.id` |                              |
| `currency`     | currency_code | no   |                                             |                              |
| `amount`       | bigint        | no   |                                             |                              |
| `country`      | text          | yes  |                                             | `KE`, `UG`, `TZ`, `MW`, `BW` |
| `programme_id` | uuid          | yes  | ref → registry-svc `programmes.id`          |                              |
| `received_at`  | timestamptz   | no   |                                             |                              |
| `available`    | bigint        | no   |                                             |                              |
| `allocated`    | bigint        | no   |                                             |                              |

### ledger-svc: allocations

Money given from gifts to a programme's fund. Append-only.

| Column         | Type          | Null | Key                      | Allowed values |
| -------------- | ------------- | ---- | ------------------------ | -------------- |
| `id`           | uuid          | no   | **PK**                   |                |
| `programme_id` | uuid          | no   | **FK** → `programmes.id` |                |
| `currency`     | currency_code | no   |                          |                |
| `amount`       | bigint        | no   |                          |                |
| `fund_amount`  | bigint        | no   |                          |                |
| `fx_rate_id`   | text          | yes  | **FK** → `fx_rates.id`   |                |
| `reason`       | text          | yes  |                          |                |
| `created_at`   | timestamptz   | no   |                          |                |

### ledger-svc: gift_movements

Every change to what is left of a gift, with the entry that booked it. Append-only.

| Column          | Type   | Null | Key                                     | Allowed values |
| --------------- | ------ | ---- | --------------------------------------- | -------------- |
| `entry_id`      | uuid   | no   | **PK**<br>**FK** → `journal_entries.id` |                |
| `donation_id`   | uuid   | no   | **PK**<br>**FK** → `gifts.donation_id`  |                |
| `change`        | bigint | no   |                                         |                |
| `allocation_id` | uuid   | yes  | **FK** → `allocations.id`               |                |
| `fund_amount`   | bigint | yes  |                                         |                |

- Primary key: (`entry_id`, `donation_id`).

### ledger-svc: refund_holds

Money set aside for a refund before the gateway is asked. Append-only.

| Column            | Type        | Null | Key                                       | Allowed values    |
| ----------------- | ----------- | ---- | ----------------------------------------- | ----------------- |
| `id`              | uuid        | no   | **PK**<br>ref → donation-svc `refunds.id` |                   |
| `donation_id`     | uuid        | no   | **FK** → `gifts.donation_id`              |                   |
| `from_gift`       | bigint      | no   |                                           |                   |
| `from_reserve`    | bigint      | no   |                                           |                   |
| `coverage_source` | text        | yes  |                                           | `general_reserve` |
| `created_at`      | timestamptz | no   |                                           |                   |

### ledger-svc: allocation_reversals

A gift's part of an allocation that was taken back. Append-only.

| Column          | Type        | Null | Key                                    | Allowed values |
| --------------- | ----------- | ---- | -------------------------------------- | -------------- |
| `allocation_id` | uuid        | no   | **PK**<br>**FK** → `allocations.id`    |                |
| `donation_id`   | uuid        | no   | **PK**<br>**FK** → `gifts.donation_id` |                |
| `refund_id`     | uuid        | no   | ref → donation-svc `refunds.id`        |                |
| `entry_id`      | uuid        | no   | **FK** → `journal_entries.id`<br>UQ    |                |
| `created_at`    | timestamptz | no   |                                        |                |

- Primary key: (`allocation_id`, `donation_id`).

## risk-svc

Screens gifts and payouts, and keeps fraud cases (§6.3, §9.4). Ids and keyed hashes only.

Also has [`outbox`](#outbox), [`inbox`](#inbox) and [`inbox_aggregate_versions`](#inbox_aggregate_versions).

```mermaid
erDiagram
  screenings ||--o{ blocks : "screening_id"
  payout_screenings ||--o{ payout_holds : "screening_id"
  fraud_cases ||--o{ fraud_case_signals : "case_id"
  fraud_cases ||--o{ fraud_case_people : "case_id"
  screenings {
    uuid id PK
  }
  blocks {
    uuid id PK
    uuid screening_id FK
  }
  payout_screenings {
    uuid id PK
  }
  payout_holds {
    uuid screening_id PK, FK
    uuid transfer_id PK
  }
  fraud_cases {
    uuid id PK
  }
  fraud_case_signals {
    uuid case_id PK, FK
    text signal PK
  }
  fraud_case_people {
    uuid case_id PK, FK
    uuid beneficiary_id PK
  }
```

### risk-svc: screenings

A question about a gift, our answer, and what became of the payment.

| Column        | Type        | Null | Key                                          | Allowed values                 |
| ------------- | ----------- | ---- | -------------------------------------------- | ------------------------------ |
| `id`          | uuid        | no   | **PK**<br>ref → donation-svc `screenings.id` |                                |
| `stage`       | text        | no   |                                              | `gift`, `payment`              |
| `donation_id` | uuid        | no   | ref → donation-svc `donations.id`            |                                |
| `donor_id`    | uuid        | no   | ref → donation-svc `donors.id`               |                                |
| `method`      | text        | no   |                                              | `card`, `mpesa`                |
| `amount`      | bigint      | no   |                                              |                                |
| `currency`    | text        | no   |                                              |                                |
| `small`       | boolean     | no   |                                              |                                |
| `network`     | text        | yes  |                                              |                                |
| `email`       | text        | yes  |                                              |                                |
| `instrument`  | text        | yes  |                                              |                                |
| `late`        | boolean     | no   |                                              |                                |
| `outcome`     | text        | no   |                                              | `allow`, `verify`, `block`     |
| `rules`       | text[]      | no   |                                              |                                |
| `list_entry`  | text        | yes  |                                              |                                |
| `payment`     | text        | yes  |                                              | `declined`, `paid`, `disputed` |
| `created_at`  | timestamptz | no   |                                              |                                |

### risk-svc: blocks

A network that tested cards. No card gift is taken from it for a while.

| Column         | Type        | Null | Key                      | Allowed values |
| -------------- | ----------- | ---- | ------------------------ | -------------- |
| `id`           | uuid        | no   | **PK**                   |                |
| `network`      | text        | yes  |                          |                |
| `screening_id` | uuid        | no   | **FK** → `screenings.id` |                |
| `created_at`   | timestamptz | no   |                          |                |
| `until`        | timestamptz | no   |                          |                |
| `lifted_at`    | timestamptz | yes  |                          |                |
| `lifted_by`    | text        | yes  |                          |                |
| `lift_reason`  | text        | yes  |                          |                |

### risk-svc: payout_screenings

A part of a payout batch that was screened.

| Column         | Type        | Null | Key                                  | Allowed values |
| -------------- | ----------- | ---- | ------------------------------------ | -------------- |
| `id`           | uuid        | no   | **PK**                               |                |
| `batch_id`     | uuid        | no   | ref → payout-svc `payout_batches.id` |                |
| `programme_id` | uuid        | no   | ref → registry-svc `programmes.id`   |                |
| `amount`       | bigint      | no   |                                      |                |
| `currency`     | text        | no   |                                      |                |
| `payees`       | integer     | no   |                                      |                |
| `created_at`   | timestamptz | no   |                                      |                |

### risk-svc: payout_holds

Whom a screening held back, and by which rules.

| Column           | Type   | Null | Key                                       | Allowed values |
| ---------------- | ------ | ---- | ----------------------------------------- | -------------- |
| `screening_id`   | uuid   | no   | **PK**<br>**FK** → `payout_screenings.id` |                |
| `transfer_id`    | uuid   | no   | **PK**<br>ref → payout-svc `transfers.id` |                |
| `beneficiary_id` | uuid   | no   | ref → registry-svc `beneficiaries.id`     |                |
| `rules`          | text[] | no   |                                           |                |

- Primary key: (`screening_id`, `transfer_id`).

### risk-svc: enrollments

Who enrolled whom, when and where, as the registry tells it.

| Column           | Type        | Null | Key                                             | Allowed values |
| ---------------- | ----------- | ---- | ----------------------------------------------- | -------------- |
| `beneficiary_id` | uuid        | no   | **PK**<br>ref → registry-svc `beneficiaries.id` |                |
| `programme_id`   | uuid        | no   | ref → registry-svc `programmes.id`              |                |
| `country`        | text        | no   |                                                 |                |
| `officer_id`     | text        | no   |                                                 |                |
| `enrolled_at`    | timestamptz | no   |                                                 |                |
| `outside_area`   | boolean     | no   |                                                 |                |
| `same_point`     | uuid[]      | no   |                                                 |                |
| `recorded_at`    | timestamptz | yes  |                                                 |                |

### risk-svc: payout_numbers

A payout number and what is suspicious about it: other owners, SIM swaps, an unlike name.

| Column           | Type        | Null | Key                                                  | Allowed values |
| ---------------- | ----------- | ---- | ---------------------------------------------------- | -------------- |
| `instrument_id`  | uuid        | no   | **PK**<br>ref → registry-svc `payout_instruments.id` |                |
| `beneficiary_id` | uuid        | no   | ref → registry-svc `beneficiaries.id`                |                |
| `programme_id`   | uuid        | no   | ref → registry-svc `programmes.id`                   |                |
| `agent_id`       | text        | no   | ref → registry-svc `agents.id`                       |                |
| `name_score`     | integer     | yes  |                                                      |                |
| `sim_swapped_at` | timestamptz | yes  |                                                      |                |
| `shared_with`    | uuid[]      | no   |                                                      |                |
| `registered_at`  | timestamptz | no   |                                                      |                |

### risk-svc: payments

What was paid, for the fraud-loss rate.

| Column           | Type        | Null | Key                                       | Allowed values |
| ---------------- | ----------- | ---- | ----------------------------------------- | -------------- |
| `transfer_id`    | uuid        | no   | **PK**<br>ref → payout-svc `transfers.id` |                |
| `beneficiary_id` | uuid        | no   | ref → registry-svc `beneficiaries.id`     |                |
| `programme_id`   | uuid        | no   | ref → registry-svc `programmes.id`        |                |
| `country`        | text        | no   |                                           |                |
| `amount`         | bigint      | no   |                                           |                |
| `currency`       | text        | no   |                                           |                |
| `paid_at`        | timestamptz | no   |                                           |                |

### risk-svc: risk_thresholds

From which score a programme opens a case, and from which it does not pay.

| Column         | Type        | Null | Key                                          | Allowed values |
| -------------- | ----------- | ---- | -------------------------------------------- | -------------- |
| `programme_id` | uuid        | no   | **PK**<br>ref → registry-svc `programmes.id` |                |
| `case_from`    | integer     | no   |                                              |                |
| `hold_from`    | integer     | no   |                                              |                |
| `version`      | integer     | no   |                                              |                |
| `changed_by`   | text        | no   |                                              |                |
| `changed_at`   | timestamptz | no   |                                              |                |

### risk-svc: fraud_cases

A case about an officer or a beneficiary. `subject_id` is the officer's id or the beneficiary's, by `subject_type`.

| Column         | Type        | Null | Key                                | Allowed values                                 |
| -------------- | ----------- | ---- | ---------------------------------- | ---------------------------------------------- |
| `id`           | uuid        | no   | **PK**                             |                                                |
| `programme_id` | uuid        | no   | ref → registry-svc `programmes.id` |                                                |
| `country`      | text        | no   |                                    |                                                |
| `subject_type` | text        | no   |                                    | `officer`, `beneficiary`                       |
| `subject_id`   | text        | no   |                                    |                                                |
| `status`       | text        | no   |                                    | `open`, `investigating`, `confirmed`, `closed` |
| `fraud`        | boolean     | yes  |                                    |                                                |
| `version`      | integer     | no   |                                    |                                                |
| `opened_at`    | timestamptz | no   |                                    |                                                |
| `analyst`      | text        | yes  |                                    |                                                |
| `closed_at`    | timestamptz | yes  |                                    |                                                |

- Unique: `(programme_id, subject_type, subject_id)` where `status <> 'closed'`.

### risk-svc: fraud_case_signals

A signal that led to a case.

| Column     | Type        | Null | Key                                 | Allowed values |
| ---------- | ----------- | ---- | ----------------------------------- | -------------- |
| `case_id`  | uuid        | no   | **PK**<br>**FK** → `fraud_cases.id` |                |
| `signal`   | text        | no   | **PK**                              |                |
| `score`    | integer     | no   |                                     |                |
| `people`   | integer     | no   |                                     |                |
| `found_at` | timestamptz | no   |                                     |                |

- Primary key: (`case_id`, `signal`).

### risk-svc: fraud_case_people

The people a case points to, and whether it was fraud.

| Column           | Type    | Null | Key                                             | Allowed values |
| ---------------- | ------- | ---- | ----------------------------------------------- | -------------- |
| `case_id`        | uuid    | no   | **PK**<br>**FK** → `fraud_cases.id`             |                |
| `beneficiary_id` | uuid    | no   | **PK**<br>ref → registry-svc `beneficiaries.id` |                |
| `fraud`          | boolean | no   |                                                 |                |

- Primary key: (`case_id`, `beneficiary_id`).

### risk-svc: photos

Whom else somebody's photo is of. The photos are in the vault.

| Column           | Type        | Null | Key                                             | Allowed values |
| ---------------- | ----------- | ---- | ----------------------------------------------- | -------------- |
| `beneficiary_id` | uuid        | no   | **PK**<br>ref → registry-svc `beneficiaries.id` |                |
| `same_photo`     | uuid[]      | no   |                                                 |                |
| `checked_at`     | timestamptz | no   |                                                 |                |

## payout-svc

Batches, approvals and the saga of each payment (§8).

Also has [`outbox`](#outbox).

```mermaid
erDiagram
  payout_batches ||--o{ batch_approvals : "batch_id, maker_id"
  payout_batches ||--o{ transfers : "batch_id, cycle_id"
  transfers ||--o{ transfer_attempts : "transfer_id"
  transfers ||--o{ transfer_resolutions : "transfer_id"
  payout_batches {
    uuid id PK
  }
  batch_approvals {
    uuid batch_id PK, FK
    text approver_id PK
    text maker_id FK
  }
  transfers {
    uuid id PK
    uuid batch_id FK
    uuid cycle_id FK
  }
  transfer_attempts {
    uuid id PK
    uuid transfer_id FK
  }
  transfer_resolutions {
    uuid id PK
    uuid transfer_id FK
  }
```

### payout-svc: payout_batches

One run of payments for a programme's cycle, from draft to completed. What people approve cannot change afterwards.

| Column             | Type        | Null | Key                                      | Allowed values                                                                                              |
| ------------------ | ----------- | ---- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `id`               | uuid        | no   | **PK**                                   |                                                                                                             |
| `cycle_id`         | uuid        | no   | ref → registry-svc `programme_cycles.id` |                                                                                                             |
| `programme_id`     | uuid        | no   | ref → registry-svc `programmes.id`       |                                                                                                             |
| `country`          | text        | no   |                                          |                                                                                                             |
| `amount`           | bigint      | no   |                                          |                                                                                                             |
| `currency`         | text        | no   |                                          |                                                                                                             |
| `pay_on`           | date        | no   |                                          |                                                                                                             |
| `status`           | text        | no   |                                          | `draft`, `risk_screened`, `approved`, `funded`, `dispatching`, `completed`, `partially_failed`, `cancelled` |
| `version`          | integer     | no   |                                          |                                                                                                             |
| `created_by`       | text        | no   |                                          |                                                                                                             |
| `created_at`       | timestamptz | no   |                                          |                                                                                                             |
| `fx_rate_id`       | text        | no   | ref → ledger-svc `fx_rates.id`           |                                                                                                             |
| `fx_numerator`     | bigint      | no   |                                          |                                                                                                             |
| `fx_denominator`   | bigint      | no   |                                          |                                                                                                             |
| `collect_after`    | uuid        | yes  |                                          |                                                                                                             |
| `collected_at`     | timestamptz | yes  |                                          |                                                                                                             |
| `skipped`          | integer     | no   |                                          |                                                                                                             |
| `payable`          | integer     | yes  |                                          |                                                                                                             |
| `held`             | integer     | yes  |                                          |                                                                                                             |
| `total`            | bigint      | yes  |                                          |                                                                                                             |
| `fund_total`       | bigint      | yes  |                                          |                                                                                                             |
| `approvals_needed` | integer     | yes  |                                          | `1`, `2`                                                                                                    |
| `funding_asked_at` | timestamptz | yes  |                                          |                                                                                                             |
| `funding_problem`  | text        | yes  |                                          |                                                                                                             |
| `cancelled_by`     | text        | yes  |                                          |                                                                                                             |
| `cancel_reason`    | text        | yes  |                                          |                                                                                                             |

- Unique: (`id`, `created_by`).
- Unique: (`id`, `cycle_id`).

### payout-svc: batch_approvals

One person's approval of a batch. The maker cannot be the approver.

| Column        | Type        | Null | Key                                    | Allowed values |
| ------------- | ----------- | ---- | -------------------------------------- | -------------- |
| `batch_id`    | uuid        | no   | **PK**<br>**FK** → `payout_batches.id` |                |
| `approver_id` | text        | no   | **PK**                                 |                |
| `maker_id`    | text        | no   | **FK** → `payout_batches.created_by`   |                |
| `approved_at` | timestamptz | no   |                                        |                |

- Primary key: (`batch_id`, `approver_id`).
- Composite foreign key: (`batch_id`, `maker_id`) → `payout_batches` (`id`, `created_by`).

### payout-svc: transfers

One payment to one beneficiary.

| Column              | Type        | Null | Key                                        | Allowed values                                                                                                                                                                     |
| ------------------- | ----------- | ---- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                | uuid        | no   | **PK**                                     |                                                                                                                                                                                    |
| `batch_id`          | uuid        | no   | **FK** → `payout_batches.id`               |                                                                                                                                                                                    |
| `cycle_id`          | uuid        | no   | **FK** → `payout_batches.cycle_id`         |                                                                                                                                                                                    |
| `beneficiary_id`    | uuid        | no   | ref → registry-svc `beneficiaries.id`      |                                                                                                                                                                                    |
| `instrument_id`     | uuid        | no   | ref → registry-svc `payout_instruments.id` |                                                                                                                                                                                    |
| `rail`              | text        | no   |                                            |                                                                                                                                                                                    |
| `number_token`      | text        | no   | ref → vault-svc `tokens.token`             |                                                                                                                                                                                    |
| `bank_code`         | text        | yes  |                                            |                                                                                                                                                                                    |
| `language`          | text        | no   |                                            |                                                                                                                                                                                    |
| `number_changed_at` | timestamptz | yes  |                                            |                                                                                                                                                                                    |
| `fund_amount`       | bigint      | yes  |                                            |                                                                                                                                                                                    |
| `status`            | text        | no   |                                            | `pending`, `held`, `cancelled`, `funds_reserved`, `risk_cleared`, `submitted`, `accepted_by_rail`, `unknown`, `confirmed`, `failed`, `manual_review`, `booked`, `reserve_released` |
| `screened_at`       | timestamptz | yes  |                                            |                                                                                                                                                                                    |
| `held_for`          | text[]      | yes  |                                            |                                                                                                                                                                                    |
| `version`           | integer     | no   |                                            |                                                                                                                                                                                    |
| `reason`            | text        | yes  |                                            |                                                                                                                                                                                    |
| `booking_problem`   | text        | yes  |                                            |                                                                                                                                                                                    |
| `book_after`        | timestamptz | yes  |                                            |                                                                                                                                                                                    |

- Composite foreign key: (`batch_id`, `cycle_id`) → `payout_batches` (`id`, `cycle_id`).
- Unique: `(beneficiary_id, cycle_id)` where `status NOT IN ('held', 'cancelled')`.

### payout-svc: transfer_attempts

One try at paying a transfer, saved before the rail hears of it (ADR-0005). It also keeps the time of the next try (ADR-0017).

| Column         | Type        | Null | Key                     | Allowed values                                                              |
| -------------- | ----------- | ---- | ----------------------- | --------------------------------------------------------------------------- |
| `id`           | uuid        | no   | **PK**                  |                                                                             |
| `transfer_id`  | uuid        | no   | **FK** → `transfers.id` |                                                                             |
| `number`       | integer     | no   |                         |                                                                             |
| `rail`         | text        | no   |                         |                                                                             |
| `reference`    | uuid        | no   | UQ                      |                                                                             |
| `status`       | text        | no   |                         | `queued`, `submitted`, `accepted_by_rail`, `unknown`, `confirmed`, `failed` |
| `created_at`   | timestamptz | no   |                         |                                                                             |
| `published_at` | timestamptz | yes  |                         |                                                                             |
| `due_at`       | timestamptz | no   |                         |                                                                             |
| `submitted_at` | timestamptz | yes  |                         |                                                                             |
| `ended_at`     | timestamptz | yes  |                         |                                                                             |
| `rail_id`      | text        | yes  |                         |                                                                             |
| `failure_code` | text        | yes  |                         |                                                                             |
| `ask_at`       | timestamptz | yes  |                         |                                                                             |
| `asks`         | integer     | no   |                         |                                                                             |
| `account`      | text        | yes  |                         |                                                                             |
| `tries`        | integer     | no   |                         |                                                                             |
| `ask_tries`    | integer     | no   |                         |                                                                             |

- Unique: (`transfer_id`, `number`).
- Unique: (`rail`, `rail_id`).
- Unique: `(transfer_id)` where `status <> 'failed'`.

### payout-svc: payout_stops

A kill switch for a programme, country or rail. `subject` names it, by `kind`.

| Column        | Type        | Null | Key    | Allowed values                 |
| ------------- | ----------- | ---- | ------ | ------------------------------ |
| `id`          | uuid        | no   | **PK** |                                |
| `kind`        | text        | no   |        | `programme`, `country`, `rail` |
| `subject`     | text        | no   |        |                                |
| `reason`      | text        | no   |        |                                |
| `stopped_by`  | text        | no   |        |                                |
| `stopped_at`  | timestamptz | no   |        |                                |
| `lifted_by`   | text        | yes  |        |                                |
| `lifted_at`   | timestamptz | yes  |        |                                |
| `lift_reason` | text        | yes  |        |                                |

- Unique: `(kind, subject)` where `lifted_at IS NULL`.

### payout-svc: transfer_resolutions

How two people ended a payment whose outcome the rail could not tell.

| Column        | Type        | Null | Key                     | Allowed values                  |
| ------------- | ----------- | ---- | ----------------------- | ------------------------------- |
| `id`          | uuid        | no   | **PK**                  |                                 |
| `transfer_id` | uuid        | no   | **FK** → `transfers.id` |                                 |
| `outcome`     | text        | no   |                         | `paid`, `pay_again`, `not_paid` |
| `rail_id`     | text        | yes  |                         |                                 |
| `reason`      | text        | no   |                         |                                 |
| `proposed_by` | text        | no   |                         |                                 |
| `proposed_at` | timestamptz | no   |                         |                                 |
| `decision`    | text        | yes  |                         | `approved`, `rejected`          |
| `decided_by`  | text        | yes  |                         |                                 |
| `decided_at`  | timestamptz | yes  |                         |                                 |

- Unique: `(transfer_id)` where `decision IS NULL`.

### payout-svc: rail_reports

What a sandbox rail told us it paid, to build its statement from.

| Column        | Type        | Null | Key                                 | Allowed values |
| ------------- | ----------- | ---- | ----------------------------------- | -------------- |
| `rail`        | text        | no   | **PK**                              |                |
| `rail_id`     | text        | no   | **PK**                              |                |
| `reference`   | uuid        | no   | ref → `transfer_attempts.reference` |                |
| `amount`      | bigint      | no   |                                     |                |
| `currency`    | text        | no   |                                     |                |
| `reported_at` | timestamptz | no   |                                     |                |

- Primary key: (`rail`, `rail_id`).

## registry-svc

Programmes, beneficiaries and everything about them (§9). Personal data is in the vault; here are only its tokens.

Also has [`outbox`](#outbox).

```mermaid
erDiagram
  programmes ||--o{ programme_cycles : "programme_id, currency"
  programmes ||--o{ beneficiaries : "programme_id, country"
  beneficiaries ||--o{ payout_instruments : "beneficiary_id, country"
  programmes ||--o{ programme_areas : "programme_id"
  programme_areas |o--o{ households : "area_id"
  programmes ||--o{ households : "programme_id, country"
  households |o--o| beneficiaries : "household_id, programme_id"
  beneficiaries ||--o| consents : "beneficiary_id"
  beneficiaries ||--o{ review_reasons : "beneficiary_id"
  agents ||--o{ payout_instruments : "agent_id, country"
  beneficiaries ||--o{ id_checks : "beneficiary_id"
  beneficiaries ||--o{ back_checks : "beneficiary_id"
  beneficiaries ||--o{ duplicate_candidates : "beneficiary_id"
  beneficiaries ||--o{ duplicate_candidates : "other_id"
  programmes ||--o{ eligibility_rule_sets : "programme_id"
  beneficiaries ||--o{ eligibility_decisions : "beneficiary_id"
  eligibility_rule_sets ||--o{ eligibility_decisions : "programme_id, rule_set_version"
  programmes ||--o{ field_records : "programme_id"
  field_records ||--o{ record_revisions : "record_id"
  devices ||--o{ record_revisions : "device_id"
  devices ||--o{ field_files : "device_id"
  programmes ||--o{ field_files : "programme_id"
  record_revisions ||--o{ record_files : "revision_id"
  field_files ||--o{ beneficiary_photos : "file_id"
  beneficiaries ||--o{ beneficiary_photos : "beneficiary_id"
  beneficiaries ||--o{ beneficiary_history : "beneficiary_id"
  beneficiaries |o--o{ grievances : "beneficiary_id"
  programmes {
    uuid id PK
  }
  programme_cycles {
    uuid id PK
    uuid programme_id FK
    text currency FK
  }
  beneficiaries {
    uuid id PK
    uuid programme_id FK
    text country FK
    uuid household_id FK
  }
  payout_instruments {
    uuid id PK
    uuid beneficiary_id FK
    text country FK
    text agent_id FK
  }
  programme_areas {
    uuid id PK
    uuid programme_id FK
  }
  households {
    uuid id PK
    uuid programme_id FK
    text country FK
    uuid area_id FK
  }
  consents {
    uuid beneficiary_id PK, FK
  }
  review_reasons {
    uuid id PK
    uuid beneficiary_id FK
  }
  agents {
    text id PK
  }
  id_checks {
    uuid id PK
    uuid beneficiary_id FK
  }
  back_checks {
    uuid id PK
    uuid beneficiary_id FK
  }
  duplicate_candidates {
    uuid beneficiary_id PK, FK
    uuid other_id PK, FK
    text why PK
  }
  eligibility_rule_sets {
    uuid programme_id PK, FK
    integer version PK
  }
  eligibility_decisions {
    uuid id PK
    uuid beneficiary_id FK
    uuid programme_id FK
    integer rule_set_version FK
  }
  devices {
    uuid id PK
  }
  field_records {
    uuid id PK
    uuid programme_id FK
  }
  record_revisions {
    uuid id PK
    uuid record_id FK
    uuid device_id FK
  }
  field_files {
    uuid id PK
    uuid device_id FK
    uuid programme_id FK
  }
  record_files {
    uuid revision_id PK, FK
    text role PK
  }
  beneficiary_photos {
    uuid file_id PK, FK
    uuid beneficiary_id PK, FK
  }
  beneficiary_history {
    uuid id PK
    uuid beneficiary_id FK
  }
  grievances {
    uuid id PK
    uuid beneficiary_id FK
  }
```

### registry-svc: programmes

A programme in one country, with its settings for verification.

| Column               | Type        | Null | Key    | Allowed values          |
| -------------------- | ----------- | ---- | ------ | ----------------------- |
| `id`                 | uuid        | no   | **PK** |                         |
| `name`               | text        | no   |        |                         |
| `country`            | text        | no   |        |                         |
| `currency`           | text        | no   |        |                         |
| `accounts_opened_at` | timestamptz | yes  |        |                         |
| `version`            | integer     | no   |        |                         |
| `created_at`         | timestamptz | no   |        |                         |
| `template`           | text        | no   |        | `standard`, `emergency` |
| `announced_at`       | timestamptz | yes  |        |                         |
| `back_check_percent` | integer     | no   |        |                         |
| `min_name_score`     | integer     | no   |        |                         |

- Unique: (`id`, `country`).
- Unique: (`id`, `currency`).
- Unique: `(lower(name))`.

### registry-svc: programme_cycles

One round of payments: everyone approved gets the same amount.

| Column         | Type        | Null | Key                            | Allowed values |
| -------------- | ----------- | ---- | ------------------------------ | -------------- |
| `id`           | uuid        | no   | **PK**                         |                |
| `programme_id` | uuid        | no   | **FK** → `programmes.id`       |                |
| `name`         | text        | no   |                                |                |
| `amount`       | bigint      | no   |                                |                |
| `currency`     | text        | no   | **FK** → `programmes.currency` |                |
| `pay_on`       | date        | no   |                                |                |
| `version`      | integer     | no   |                                |                |
| `created_at`   | timestamptz | no   |                                |                |

- Composite foreign key: (`programme_id`, `currency`) → `programmes` (`id`, `currency`).
- Unique: `(programme_id, lower(name))`.

### registry-svc: beneficiaries

A person, from census to approval and beyond.

| Column                    | Type        | Null | Key                                                            | Allowed values                                                                                                                   |
| ------------------------- | ----------- | ---- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `id`                      | uuid        | no   | **PK**                                                         |                                                                                                                                  |
| `programme_id`            | uuid        | no   | **FK** → `programmes.id`<br>**FK** → `households.programme_id` |                                                                                                                                  |
| `country`                 | text        | no   | **FK** → `programmes.country`                                  |                                                                                                                                  |
| `status`                  | text        | no   |                                                                | `censused`, `enrolled`, `verified`, `eligible`, `approved`, `active`, `graduated`, `rejected`, `on_hold`, `flagged`, `withdrawn` |
| `language`                | text        | no   |                                                                |                                                                                                                                  |
| `full_name_token`         | text        | no   | UQ<br>ref → vault-svc `tokens.token`                           |                                                                                                                                  |
| `national_id_token`       | text        | yes  | UQ<br>ref → vault-svc `tokens.token`                           |                                                                                                                                  |
| `date_of_birth_token`     | text        | yes  | UQ<br>ref → vault-svc `tokens.token`                           |                                                                                                                                  |
| `version`                 | integer     | no   |                                                                |                                                                                                                                  |
| `created_at`              | timestamptz | no   |                                                                |                                                                                                                                  |
| `household_id`            | uuid        | yes  | **FK** → `households.id`<br>UQ                                 |                                                                                                                                  |
| `enrollment_id`           | uuid        | yes  | UQ                                                             |                                                                                                                                  |
| `enrolled_by`             | text        | yes  |                                                                |                                                                                                                                  |
| `enrolled_at`             | timestamptz | yes  |                                                                |                                                                                                                                  |
| `enrolled_location_token` | text        | yes  | UQ<br>ref → vault-svc `tokens.token`                           |                                                                                                                                  |
| `enrolled_cell`           | text        | yes  |                                                                |                                                                                                                                  |
| `registration_code`       | text        | yes  | UQ                                                             |                                                                                                                                  |
| `held_from`               | text        | yes  |                                                                | `censused`, `enrolled`, `verified`, `eligible`, `approved`, `active`                                                             |
| `verified_by`             | text        | yes  |                                                                |                                                                                                                                  |
| `verified_at`             | timestamptz | yes  |                                                                |                                                                                                                                  |
| `duplicates_checked_at`   | timestamptz | yes  |                                                                |                                                                                                                                  |
| `enrollment_recorded_at`  | timestamptz | yes  |                                                                |                                                                                                                                  |
| `corrected_by`            | uuid        | yes  | ref → `record_revisions.id`                                    |                                                                                                                                  |

- Composite foreign key: (`programme_id`, `country`) → `programmes` (`id`, `country`).
- Composite foreign key: (`household_id`, `programme_id`) → `households` (`id`, `programme_id`).
- Unique: (`id`, `country`).

### registry-svc: payout_instruments

The phone or bank account a beneficiary is paid on, and what the checks of it found.

| Column               | Type        | Null | Key                                                           | Allowed values                                                    |
| -------------------- | ----------- | ---- | ------------------------------------------------------------- | ----------------------------------------------------------------- |
| `id`                 | uuid        | no   | **PK**                                                        |                                                                   |
| `beneficiary_id`     | uuid        | no   | **FK** → `beneficiaries.id`                                   |                                                                   |
| `country`            | text        | no   | **FK** → `beneficiaries.country`<br>**FK** → `agents.country` |                                                                   |
| `rail`               | text        | no   |                                                               |                                                                   |
| `number_token`       | text        | no   | UQ<br>ref → vault-svc `tokens.token`                          |                                                                   |
| `bank_code`          | text        | yes  |                                                               |                                                                   |
| `agent_id`           | text        | no   | **FK** → `agents.id`                                          |                                                                   |
| `active`             | boolean     | no   |                                                               |                                                                   |
| `created_at`         | timestamptz | no   |                                                               |                                                                   |
| `name_check`         | text        | yes  |                                                               | `match`, `mismatch`, `no_account`, `not_supported`, `unavailable` |
| `name_score`         | integer     | yes  |                                                               |                                                                   |
| `sharing_checked_at` | timestamptz | yes  |                                                               |                                                                   |
| `sim_swapped_at`     | timestamptz | yes  |                                                               |                                                                   |

- Composite foreign key: (`beneficiary_id`, `country`) → `beneficiaries` (`id`, `country`).
- Composite foreign key: (`agent_id`, `country`) → `agents` (`id`, `country`).
- Unique: `(beneficiary_id)` where `active`.

### registry-svc: programme_areas

A target area, as H3 cells.

| Column         | Type        | Null | Key                      | Allowed values |
| -------------- | ----------- | ---- | ------------------------ | -------------- |
| `id`           | uuid        | no   | **PK**                   |                |
| `programme_id` | uuid        | no   | **FK** → `programmes.id` |                |
| `name`         | text        | no   |                          |                |
| `cells`        | text[]      | no   |                          |                |
| `created_at`   | timestamptz | no   |                          |                |

- Unique: `(programme_id, lower(name))`.

### registry-svc: households

A household counted in the census.

| Column               | Type        | Null | Key                                  | Allowed values |
| -------------------- | ----------- | ---- | ------------------------------------ | -------------- |
| `id`                 | uuid        | no   | **PK**                               |                |
| `programme_id`       | uuid        | no   | **FK** → `programmes.id`             |                |
| `country`            | text        | no   | **FK** → `programmes.country`        |                |
| `location_token`     | text        | no   | UQ<br>ref → vault-svc `tokens.token` |                |
| `cell`               | text        | no   |                                      |                |
| `area_id`            | uuid        | yes  | **FK** → `programme_areas.id`        |                |
| `members`            | integer     | no   |                                      |                |
| `after_announcement` | boolean     | no   |                                      |                |
| `recorded_by`        | text        | no   |                                      |                |
| `created_at`         | timestamptz | no   |                                      |                |

- Composite foreign key: (`programme_id`, `country`) → `programmes` (`id`, `country`).
- Unique: (`id`, `programme_id`).

### registry-svc: consents

The consent a beneficiary gave before anything was collected.

| Column            | Type        | Null | Key                                   | Allowed values       |
| ----------------- | ----------- | ---- | ------------------------------------- | -------------------- |
| `beneficiary_id`  | uuid        | no   | **PK**<br>**FK** → `beneficiaries.id` |                      |
| `language`        | text        | no   |                                       |                      |
| `method`          | text        | no   |                                       | `signature`, `audio` |
| `statement`       | text        | no   |                                       |                      |
| `evidence_sha256` | text        | no   |                                       |                      |
| `given_at`        | timestamptz | no   |                                       |                      |
| `recorded_by`     | text        | no   |                                       |                      |
| `recorded_at`     | timestamptz | no   |                                       |                      |
| `evidence_token`  | text        | yes  | ref → vault-svc `files.token`         |                      |

### registry-svc: review_reasons

Why somebody is on hold or flagged. They go on once every one is closed. `subject` is a payout number's id where it is about one.

| Column           | Type        | Null | Key                         | Allowed values |
| ---------------- | ----------- | ---- | --------------------------- | -------------- |
| `id`             | uuid        | no   | **PK**                      |                |
| `beneficiary_id` | uuid        | no   | **FK** → `beneficiaries.id` |                |
| `reason`         | text        | no   |                             |                |
| `subject`        | text        | no   |                             |                |
| `opened_at`      | timestamptz | no   |                             |                |
| `closed_at`      | timestamptz | yes  |                             |                |
| `closed_by`      | text        | yes  |                             |                |

- Unique: `(beneficiary_id, reason, subject)` where `closed_at IS NULL`.

### registry-svc: agents

An independent agent who registers payout numbers, with the public half of their key.

| Column        | Type        | Null | Key    | Allowed values                      |
| ------------- | ----------- | ---- | ------ | ----------------------------------- |
| `id`          | text        | no   | **PK** |                                     |
| `country`     | text        | no   |        | `KE`, `UG`, `TZ`, `MW`, `BW`        |
| `public_key`  | text        | no   | UQ     |                                     |
| `status`      | text        | no   |        | `proposed`, `approved`, `suspended` |
| `proposed_by` | text        | no   |        |                                     |
| `approved_by` | text        | yes  |        |                                     |
| `version`     | integer     | no   |        |                                     |
| `created_at`  | timestamptz | no   |        |                                     |

- Unique: (`id`, `country`).

### registry-svc: id_checks

What the national ID register said, each time it was asked.

| Column               | Type        | Null | Key                         | Allowed values |
| -------------------- | ----------- | ---- | --------------------------- | -------------- |
| `id`                 | uuid        | no   | **PK**                      |                |
| `beneficiary_id`     | uuid        | no   | **FK** → `beneficiaries.id` |                |
| `checked_by`         | text        | no   |                             |                |
| `found`              | boolean     | no   |                             |                |
| `name_score`         | integer     | yes  |                             |                |
| `birth_date_matches` | boolean     | yes  |                             |                |
| `checked_at`         | timestamptz | no   |                             |                |

### registry-svc: back_checks

An independent call to a beneficiary.

| Column           | Type        | Null | Key                         | Allowed values                       |
| ---------------- | ----------- | ---- | --------------------------- | ------------------------------------ |
| `id`             | uuid        | no   | **PK**                      |                                      |
| `beneficiary_id` | uuid        | no   | **FK** → `beneficiaries.id` |                                      |
| `why`            | text        | no   |                             | `sample`, `review`                   |
| `status`         | text        | no   |                             | `open`, `confirmed`, `not_confirmed` |
| `attempts`       | integer     | no   |                             |                                      |
| `done_by`        | text        | yes  |                             |                                      |
| `done_at`        | timestamptz | yes  |                             |                                      |
| `version`        | integer     | no   |                             |                                      |
| `created_at`     | timestamptz | no   |                             |                                      |

- Unique: `(beneficiary_id)` where `status = 'open'`.

### registry-svc: duplicate_candidates

Two people who may be the same. People decide.

| Column           | Type        | Null | Key                                   | Allowed values                               |
| ---------------- | ----------- | ---- | ------------------------------------- | -------------------------------------------- |
| `beneficiary_id` | uuid        | no   | **PK**<br>**FK** → `beneficiaries.id` |                                              |
| `other_id`       | uuid        | no   | **PK**<br>**FK** → `beneficiaries.id` |                                              |
| `why`            | text        | no   | **PK**                                | `same_national_id`, `same_number`, `similar` |
| `score`          | integer     | yes  |                                       |                                              |
| `found_at`       | timestamptz | no   |                                       |                                              |

- Primary key: (`beneficiary_id`, `other_id`, `why`).

### registry-svc: eligibility_rule_sets

A version of a programme's rules. Append-only.

| Column         | Type        | Null | Key                                | Allowed values |
| -------------- | ----------- | ---- | ---------------------------------- | -------------- |
| `programme_id` | uuid        | no   | **PK**<br>**FK** → `programmes.id` |                |
| `version`      | integer     | no   | **PK**                             |                |
| `rules`        | jsonb       | no   |                                    |                |
| `reason`       | text        | no   |                                    |                |
| `created_by`   | text        | no   |                                    |                |
| `created_at`   | timestamptz | no   |                                    |                |

- Primary key: (`programme_id`, `version`).

### registry-svc: eligibility_decisions

What came of the rules for somebody. Append-only.

| Column             | Type        | Null | Key                                           | Allowed values |
| ------------------ | ----------- | ---- | --------------------------------------------- | -------------- |
| `id`               | uuid        | no   | **PK**                                        |                |
| `beneficiary_id`   | uuid        | no   | **FK** → `beneficiaries.id`                   |                |
| `programme_id`     | uuid        | no   | **FK** → `eligibility_rule_sets.programme_id` |                |
| `rule_set_version` | integer     | no   | **FK** → `eligibility_rule_sets.version`      |                |
| `eligible`         | boolean     | no   |                                               |                |
| `results`          | jsonb       | no   |                                               |                |
| `decided_by`       | text        | no   |                                               |                |
| `decided_at`       | timestamptz | no   |                                               |                |

- Composite foreign key: (`programme_id`, `rule_set_version`) → `eligibility_rule_sets` (`programme_id`, `version`).

### registry-svc: devices

An officer's phone, with its public key.

| Column           | Type        | Null | Key    | Allowed values      |
| ---------------- | ----------- | ---- | ------ | ------------------- |
| `id`             | uuid        | no   | **PK** |                     |
| `officer_id`     | text        | no   |        |                     |
| `public_key`     | text        | no   | UQ     |                     |
| `label`          | text        | no   |        |                     |
| `status`         | text        | no   |        | `active`, `revoked` |
| `last_seq`       | bigint      | no   |        |                     |
| `clock_ahead_ms` | bigint      | no   |        |                     |
| `registered_at`  | timestamptz | no   |        |                     |
| `last_seen_at`   | timestamptz | yes  |        |                     |
| `revoked_at`     | timestamptz | yes  |        |                     |
| `revoked_by`     | text        | yes  |        |                     |
| `revoke_reason`  | text        | yes  |        |                     |

### registry-svc: field_records

A household or enrollment from a phone, and which change of it came last. `beneficiary_id` may name somebody who is not in the registry yet.

| Column           | Type        | Null | Key                         | Allowed values            |
| ---------------- | ----------- | ---- | --------------------------- | ------------------------- |
| `id`             | uuid        | no   | **PK**                      |                           |
| `kind`           | text        | no   |                             | `household`, `enrollment` |
| `programme_id`   | uuid        | no   | **FK** → `programmes.id`    |                           |
| `beneficiary_id` | uuid        | no   | ref → `beneficiaries.id`    |                           |
| `officer_id`     | text        | no   |                             |                           |
| `revision`       | integer     | no   |                             |                           |
| `applying`       | uuid        | yes  | ref → `record_revisions.id` |                           |
| `applying_since` | timestamptz | yes  |                             |                           |
| `created_at`     | timestamptz | no   |                             |                           |

### registry-svc: record_revisions

A signed change to a record. One that conflicts is held for a person.

| Column             | Type        | Null | Key                                 | Allowed values                                          |
| ------------------ | ----------- | ---- | ----------------------------------- | ------------------------------------------------------- |
| `id`               | uuid        | no   | **PK**                              |                                                         |
| `record_id`        | uuid        | no   | **FK** → `field_records.id`         |                                                         |
| `device_id`        | uuid        | no   | **FK** → `devices.id`               |                                                         |
| `seq`              | bigint      | no   |                                     |                                                         |
| `officer_id`       | text        | no   |                                     |                                                         |
| `base_revision`    | integer     | no   |                                     |                                                         |
| `revision`         | integer     | yes  |                                     |                                                         |
| `payload_sha256`   | text        | no   |                                     |                                                         |
| `payload_token`    | text        | no   | UQ<br>ref → vault-svc `files.token` |                                                         |
| `signature`        | text        | no   |                                     |                                                         |
| `recorded_at`      | timestamptz | no   |                                     |                                                         |
| `recorded_at_ours` | timestamptz | no   |                                     |                                                         |
| `received_at`      | timestamptz | no   |                                     |                                                         |
| `state`            | text        | no   |                                     | `received`, `applied`, `held`, `discarded`              |
| `hold_reason`      | text        | yes  |                                     | `conflict`, `quarantined`, `refused`, `late_correction` |
| `problem`          | text        | yes  |                                     |                                                         |
| `decided_by`       | text        | yes  |                                     |                                                         |
| `decided_at`       | timestamptz | yes  |                                     |                                                         |
| `decision_reason`  | text        | yes  |                                     |                                                         |

- Unique: (`device_id`, `seq`).
- Unique: (`record_id`, `revision`).

### registry-svc: field_files

A photo or consent evidence sent by a phone.

| Column         | Type        | Null | Key                                 | Allowed values              |
| -------------- | ----------- | ---- | ----------------------------------- | --------------------------- |
| `id`           | uuid        | no   | **PK**                              |                             |
| `device_id`    | uuid        | no   | **FK** → `devices.id`               |                             |
| `officer_id`   | text        | no   |                                     |                             |
| `programme_id` | uuid        | no   | **FK** → `programmes.id`            |                             |
| `kind`         | text        | no   |                                     | `photo`, `consent_evidence` |
| `sha256`       | text        | no   |                                     |                             |
| `size`         | integer     | no   |                                     |                             |
| `token`        | text        | no   | UQ<br>ref → vault-svc `files.token` |                             |
| `completed_at` | timestamptz | yes  |                                     |                             |
| `created_at`   | timestamptz | no   |                                     |                             |

### registry-svc: record_files

The files a revision names. They may arrive before it or after, hence no foreign key on `file_id`.

| Column        | Type | Null | Key                                      | Allowed values              |
| ------------- | ---- | ---- | ---------------------------------------- | --------------------------- |
| `revision_id` | uuid | no   | **PK**<br>**FK** → `record_revisions.id` |                             |
| `role`        | text | no   | **PK**                                   | `photo`, `consent_evidence` |
| `file_id`     | uuid | no   | ref → `field_files.id`                   |                             |
| `sha256`      | text | no   |                                          |                             |

- Primary key: (`revision_id`, `role`).

### registry-svc: beneficiary_photos

Somebody's photo, once it and its record are here.

| Column           | Type        | Null | Key                                   | Allowed values |
| ---------------- | ----------- | ---- | ------------------------------------- | -------------- |
| `file_id`        | uuid        | no   | **PK**<br>**FK** → `field_files.id`   |                |
| `beneficiary_id` | uuid        | no   | **PK**<br>**FK** → `beneficiaries.id` |                |
| `token`          | text        | no   | ref → vault-svc `files.token`         |                |
| `checked_at`     | timestamptz | yes  |                                       |                |
| `created_at`     | timestamptz | no   |                                       |                |

- Primary key: (`file_id`, `beneficiary_id`).

### registry-svc: sync_feed

What phones are told when they sync. `subject` is the id of a programme, beneficiary or record, by `topic`. Triggers fill it.

| Column       | Type        | Null | Key    | Allowed values                  |
| ------------ | ----------- | ---- | ------ | ------------------------------- |
| `position`   | bigint      | no   | **PK** |                                 |
| `txid`       | xid8        | no   |        |                                 |
| `officer_id` | text        | yes  |        |                                 |
| `topic`      | text        | no   |        | `programme`, `person`, `record` |
| `subject`    | uuid        | no   |        |                                 |
| `written_at` | timestamptz | no   |        |                                 |

### registry-svc: beneficiary_history

What happened to somebody, for the staff who look after them.

| Column            | Type        | Null | Key                         | Allowed values              |
| ----------------- | ----------- | ---- | --------------------------- | --------------------------- |
| `id`              | uuid        | no   | **PK**                      |                             |
| `beneficiary_id`  | uuid        | no   | **FK** → `beneficiaries.id` |                             |
| `version`         | integer     | no   |                             |                             |
| `action`          | text        | no   |                             |                             |
| `actor_type`      | text        | no   |                             | `user`, `service`, `system` |
| `actor_id`        | text        | no   |                             |                             |
| `status`          | text        | no   |                             |                             |
| `previous_status` | text        | yes  |                             |                             |
| `review_reasons`  | text[]      | no   |                             |                             |
| `reason`          | text        | yes  |                             |                             |
| `at`              | timestamptz | no   |                             |                             |

### registry-svc: grievances

A grievance by USSD or SMS. Linked to a beneficiary if we know the number.

| Column           | Type        | Null | Key                            | Allowed values                                                             |
| ---------------- | ----------- | ---- | ------------------------------ | -------------------------------------------------------------------------- |
| `id`             | uuid        | no   | **PK**                         |                                                                            |
| `number`         | text        | no   | UQ                             |                                                                            |
| `channel`        | text        | no   |                                | `ussd`, `sms`                                                              |
| `source_id`      | text        | no   |                                |                                                                            |
| `country`        | text        | no   |                                | `KE`, `UG`, `TZ`, `MW`, `BW`                                               |
| `kind`           | text        | no   |                                | `not_received`, `wrong_person`, `money_taken`, `staff_misconduct`, `other` |
| `beneficiary_id` | uuid        | yes  | **FK** → `beneficiaries.id`    |                                                                            |
| `words_token`    | text        | yes  | ref → vault-svc `tokens.token` |                                                                            |
| `status`         | text        | no   |                                | `open`, `taken`, `resolved`                                                |
| `holding`        | boolean     | no   |                                |                                                                            |
| `owner`          | text        | yes  |                                |                                                                            |
| `resolution`     | text        | yes  |                                |                                                                            |
| `resolved_by`    | text        | yes  |                                |                                                                            |
| `resolved_at`    | timestamptz | yes  |                                |                                                                            |
| `version`        | integer     | no   |                                |                                                                            |
| `filed_at`       | timestamptz | no   |                                |                                                                            |

- Unique: (`channel`, `source_id`).

## vault-svc

Personal data, encrypted (§5.5). The only service that can open it.

Also has [`outbox`](#outbox).

```mermaid
erDiagram
  requests ||--o{ tokens : "caller, request_id"
  files ||--o{ file_parts : "token"
  requests {
    text caller PK
    uuid request_id PK
  }
  tokens {
    text token PK
    text caller FK
    uuid request_id FK
  }
  files {
    text token PK
  }
  file_parts {
    text token PK, FK
    smallint n PK
  }
```

### vault-svc: requests

A request to tokenise values, so that repeating it gives the same tokens.

| Column        | Type        | Null | Key    | Allowed values |
| ------------- | ----------- | ---- | ------ | -------------- |
| `caller`      | text        | no   | **PK** |                |
| `request_id`  | uuid        | no   | **PK** |                |
| `fingerprint` | text        | no   |        |                |
| `created_at`  | timestamptz | no   |        |                |
| `indexed`     | boolean     | no   |        |                |

- Primary key: (`caller`, `request_id`).

### vault-svc: tokens

One encrypted value. `lookup_hash` finds equal phones, accounts and IDs without decrypting.

| Column        | Type                | Null | Key                            | Allowed values                                                                                    |
| ------------- | ------------------- | ---- | ------------------------------ | ------------------------------------------------------------------------------------------------- |
| `token`       | text                | no   | **PK**                         |                                                                                                   |
| `kind`        | text                | no   |                                | `phone`, `account`, `national_id`, `full_name`, `date_of_birth`, `gps`, `grievance`, `allegation` |
| `country`     | text                | no   |                                | `KE`, `UG`, `TZ`, `MW`, `BW`                                                                      |
| `caller`      | text                | no   | **FK** → `requests.caller`     |                                                                                                   |
| `request_id`  | uuid                | no   | **FK** → `requests.request_id` |                                                                                                   |
| `position`    | smallint            | no   |                                |                                                                                                   |
| `sealed`      | bytea               | no   |                                |                                                                                                   |
| `wrapped_key` | text                | no   |                                |                                                                                                   |
| `key_version` | integer (generated) | no   |                                |                                                                                                   |
| `lookup_hash` | text                | yes  |                                |                                                                                                   |
| `created_at`  | timestamptz         | no   |                                |                                                                                                   |

- Composite foreign key: (`caller`, `request_id`) → `requests` (`caller`, `request_id`).
- Unique: (`caller`, `request_id`, `position`).

### vault-svc: person_index

Keyed hashes for finding similar people across a country (ADR-0009). Deliberately linked to nothing.

| Column   | Type  | Null | Key    | Allowed values |
| -------- | ----- | ---- | ------ | -------------- |
| `hash`   | bytea | no   | **PK** |                |
| `sealed` | bytea | no   |        |                |

### vault-svc: files

A photo, consent evidence or held record (ADR-0010).

| Column         | Type                | Null | Key    | Allowed values                        |
| -------------- | ------------------- | ---- | ------ | ------------------------------------- |
| `token`        | text                | no   | **PK** |                                       |
| `kind`         | text                | no   |        | `photo`, `consent_evidence`, `record` |
| `content_type` | text                | no   |        |                                       |
| `country`      | text                | no   |        | `KE`, `UG`, `TZ`, `MW`, `BW`          |
| `caller`       | text                | no   |        |                                       |
| `request_id`   | uuid                | no   |        |                                       |
| `size`         | integer             | no   |        |                                       |
| `sha256`       | text                | no   |        |                                       |
| `parts`        | smallint            | no   |        |                                       |
| `wrapped_key`  | text                | no   |        |                                       |
| `key_version`  | integer (generated) | no   |        |                                       |
| `photo_hash`   | bigint              | yes  |        |                                       |
| `completed_at` | timestamptz         | yes  |        |                                       |
| `created_at`   | timestamptz         | no   |        |                                       |

- Unique: (`caller`, `request_id`).

### vault-svc: file_parts

A part of a file, sealed on its own.

| Column   | Type     | Null | Key                              | Allowed values |
| -------- | -------- | ---- | -------------------------------- | -------------- |
| `token`  | text     | no   | **PK**<br>**FK** → `files.token` |                |
| `n`      | smallint | no   | **PK**                           |                |
| `sealed` | bytea    | no   |                                  |                |

- Primary key: (`token`, `n`).

## recon-svc

Each night, holds the rails' statements against our payments and the ledger (§8.5). Its copies of both come from events (ADR-0012).

Also has [`outbox`](#outbox), [`inbox`](#inbox) and [`inbox_aggregate_versions`](#inbox_aggregate_versions).

```mermaid
erDiagram
  payments ||--o{ payment_attempts : "transfer_id"
  statements ||--o{ rail_statement_lines : "statement_id"
  recon_cases ||--o{ recon_adjustments : "case_id"
  payments {
    uuid transfer_id PK
  }
  payment_attempts {
    uuid attempt_id PK
    uuid transfer_id FK
  }
  statements {
    uuid id PK
  }
  rail_statement_lines {
    uuid statement_id PK, FK
    integer line_no PK
  }
  recon_cases {
    uuid id PK
  }
  recon_adjustments {
    uuid id PK
    uuid case_id FK
  }
```

### recon-svc: payments

A payment, as its latest event has it.

| Column         | Type        | Null | Key                                       | Allowed values |
| -------------- | ----------- | ---- | ----------------------------------------- | -------------- |
| `transfer_id`  | uuid        | no   | **PK**<br>ref → payout-svc `transfers.id` |                |
| `batch_id`     | uuid        | no   | ref → payout-svc `payout_batches.id`      |                |
| `programme_id` | uuid        | no   | ref → registry-svc `programmes.id`        |                |
| `country`      | text        | no   |                                           |                |
| `rail`         | text        | no   |                                           |                |
| `amount`       | bigint      | no   |                                           |                |
| `currency`     | text        | no   |                                           |                |
| `status`       | text        | no   |                                           |                |
| `version`      | integer     | no   |                                           |                |
| `changed_at`   | timestamptz | no   |                                           |                |

### recon-svc: payment_attempts

Each try at paying it.

| Column         | Type        | Null | Key                                                  | Allowed values |
| -------------- | ----------- | ---- | ---------------------------------------------------- | -------------- |
| `attempt_id`   | uuid        | no   | **PK**<br>ref → payout-svc `transfer_attempts.id`    |                |
| `transfer_id`  | uuid        | no   | **FK** → `payments.transfer_id`                      |                |
| `number`       | integer     | no   |                                                      |                |
| `reference`    | uuid        | no   | UQ<br>ref → payout-svc `transfer_attempts.reference` |                |
| `status`       | text        | no   |                                                      |                |
| `rail_id`      | text        | yes  |                                                      |                |
| `confirmed_at` | timestamptz | yes  |                                                      |                |

- Unique: (`transfer_id`, `number`).

### recon-svc: ledger_closings

How the ledger closed an attempt's reservation. It may arrive before the attempt, hence no foreign key.

| Column       | Type        | Null | Key                                           | Allowed values     |
| ------------ | ----------- | ---- | --------------------------------------------- | ------------------ |
| `attempt_id` | uuid        | no   | **PK**<br>ref → `payment_attempts.attempt_id` |                    |
| `entry_id`   | uuid        | no   | UQ<br>ref → ledger-svc `journal_entries.id`   |                    |
| `kind`       | text        | no   |                                               | `paid`, `released` |
| `rail`       | text        | yes  |                                               |                    |
| `amount`     | bigint      | yes  |                                               |                    |
| `currency`   | text        | yes  |                                               |                    |
| `posted_at`  | timestamptz | no   |                                               |                    |

### recon-svc: statements

A rail's statement of a day.

| Column       | Type        | Null | Key    | Allowed values                 |
| ------------ | ----------- | ---- | ------ | ------------------------------ |
| `id`         | uuid        | no   | **PK** |                                |
| `rail`       | text        | no   |        |                                |
| `day`        | date        | no   |        |                                |
| `source`     | text        | no   |        | `rail-simulator`, `payout-svc` |
| `lines`      | integer     | no   |        |                                |
| `fetched_at` | timestamptz | no   |        |                                |

- Unique: (`rail`, `day`).

### recon-svc: rail_statement_lines

A line of a statement, as the rail wrote it. Its reference is not always one we know.

| Column         | Type        | Null | Key                                | Allowed values |
| -------------- | ----------- | ---- | ---------------------------------- | -------------- |
| `statement_id` | uuid        | no   | **PK**<br>**FK** → `statements.id` |                |
| `line_no`      | integer     | no   | **PK**                             |                |
| `rail`         | text        | no   |                                    |                |
| `rail_id`      | text        | no   |                                    |                |
| `reference`    | text        | no   | ref → `payment_attempts.reference` |                |
| `amount`       | bigint      | no   |                                    |                |
| `currency`     | text        | no   |                                    |                |
| `at`           | timestamptz | no   |                                    |                |

- Primary key: (`statement_id`, `line_no`).

### recon-svc: day_matches

The result of the last match of a rail's day.

| Column       | Type        | Null | Key    | Allowed values |
| ------------ | ----------- | ---- | ------ | -------------- |
| `rail`       | text        | no   | **PK** |                |
| `day`        | date        | no   | **PK** |                |
| `items`      | integer     | no   |        |                |
| `matched`    | integer     | no   |        |                |
| `exceptions` | integer     | no   |        |                |
| `matched_at` | timestamptz | no   |        |                |

- Primary key: (`rail`, `day`).

### recon-svc: recon_cases

An exception for finance to settle.

| Column        | Type        | Null | Key                                | Allowed values                                                                                    |
| ------------- | ----------- | ---- | ---------------------------------- | ------------------------------------------------------------------------------------------------- |
| `id`          | uuid        | no   | **PK**                             |                                                                                                   |
| `kind`        | text        | no   |                                    | `missing_on_rail`, `missing_in_ledger`, `amount_mismatch`, `duplicate_on_rail`, `status_mismatch` |
| `rail`        | text        | no   |                                    |                                                                                                   |
| `day`         | date        | no   |                                    |                                                                                                   |
| `subject`     | text        | no   |                                    |                                                                                                   |
| `transfer_id` | uuid        | yes  | ref → `payments.transfer_id`       |                                                                                                   |
| `reference`   | text        | yes  | ref → `payment_attempts.reference` |                                                                                                   |
| `rail_id`     | text        | yes  |                                    |                                                                                                   |
| `amount`      | bigint      | no   |                                    |                                                                                                   |
| `currency`    | text        | no   |                                    |                                                                                                   |
| `expected`    | bigint      | yes  |                                    |                                                                                                   |
| `detail`      | text        | no   |                                    |                                                                                                   |
| `status`      | text        | no   |                                    | `open`, `taken`, `resolved`                                                                       |
| `owner`       | text        | yes  |                                    |                                                                                                   |
| `due_at`      | timestamptz | no   |                                    |                                                                                                   |
| `opened_at`   | timestamptz | no   |                                    |                                                                                                   |
| `taken_at`    | timestamptz | yes  |                                    |                                                                                                   |
| `resolved_at` | timestamptz | yes  |                                    |                                                                                                   |
| `resolution`  | text        | yes  |                                    | `explained`, `adjusted`                                                                           |
| `reason`      | text        | yes  |                                    |                                                                                                   |
| `version`     | integer     | no   |                                    |                                                                                                   |

- Unique: (`kind`, `rail`, `subject`).

### recon-svc: recon_adjustments

Money moved to settle a case: one person proposes, another approves.

| Column            | Type        | Null | Key                                         | Allowed values                     |
| ----------------- | ----------- | ---- | ------------------------------------------- | ---------------------------------- |
| `id`              | uuid        | no   | **PK**                                      |                                    |
| `case_id`         | uuid        | no   | **FK** → `recon_cases.id`                   |                                    |
| `direction`       | text        | no   |                                             | `loss`, `gain`                     |
| `amount`          | bigint      | no   |                                             |                                    |
| `currency`        | text        | no   |                                             |                                    |
| `reason`          | text        | no   |                                             |                                    |
| `proposed_by`     | text        | no   |                                             |                                    |
| `proposed_at`     | timestamptz | no   |                                             |                                    |
| `status`          | text        | no   |                                             | `proposed`, `approved`, `rejected` |
| `decided_by`      | text        | yes  |                                             |                                    |
| `decided_at`      | timestamptz | yes  |                                             |                                    |
| `decision_reason` | text        | yes  |                                             |                                    |
| `entry_id`        | uuid        | yes  | UQ<br>ref → ledger-svc `journal_entries.id` |                                    |

- Unique: `(case_id)` where `status IN ('proposed', 'approved')`.

## audit-svc

Who did what, when and why, as a hash chain (§5.6). Owned by `audit_svc_owner`; the service can only read and add.

Also has [`inbox`](#inbox) and [`inbox_aggregate_versions`](#inbox_aggregate_versions).

### audit-svc: audit_events

One recorded action. `prev_hash` holds the `hash` of the row before it. (`target_type`, `target_id`) and `aggregate_id` name records of any service. Append-only.

| Column              | Type        | Null | Key    | Allowed values |
| ------------------- | ----------- | ---- | ------ | -------------- |
| `seq`               | bigint      | no   | **PK** |                |
| `event_id`          | uuid        | no   | UQ     |                |
| `occurred_at`       | timestamptz | no   |        |                |
| `recorded_at`       | timestamptz | no   |        |                |
| `producer`          | text        | no   |        |                |
| `trace_id`          | text        | no   |        |                |
| `aggregate_id`      | text        | no   |        |                |
| `aggregate_version` | bigint      | no   |        |                |
| `actor_type`        | text        | no   |        |                |
| `actor_id`          | text        | no   |        |                |
| `action`            | text        | no   |        |                |
| `target_type`       | text        | no   |        |                |
| `target_id`         | text        | no   |        |                |
| `before_hash`       | text        | yes  |        |                |
| `after_hash`        | text        | yes  |        |                |
| `reason`            | text        | yes  |        |                |
| `prev_hash`         | text        | no   | UQ     |                |
| `hash`              | text        | no   | UQ     |                |

## notify-svc

Emails and SMS to send. No addresses or phone numbers: they are asked for when a message is sent.

Also has [`inbox`](#inbox) and [`inbox_aggregate_versions`](#inbox_aggregate_versions).

### notify-svc: emails

An email about a gift. `about` is the donation's id for a receipt and the refund's for a refund.

| Column        | Type        | Null | Key                               | Allowed values                        |
| ------------- | ----------- | ---- | --------------------------------- | ------------------------------------- |
| `id`          | uuid        | no   | **PK**                            |                                       |
| `kind`        | text        | no   |                                   | `receipt`, `refund`                   |
| `donation_id` | uuid        | no   | ref → donation-svc `donations.id` |                                       |
| `about`       | uuid        | no   |                                   |                                       |
| `amount`      | bigint      | no   |                                   |                                       |
| `currency`    | text        | no   |                                   |                                       |
| `status`      | text        | no   |                                   | `due`, `sent`, `no_address`, `failed` |
| `attempts`    | integer     | no   |                                   |                                       |
| `due_at`      | timestamptz | no   |                                   |                                       |
| `created_at`  | timestamptz | no   |                                   |                                       |

- Unique: (`kind`, `about`).

### notify-svc: sms

A message to a beneficiary about money that arrived.

| Column           | Type        | Null | Key                                   | Allowed values                                 |
| ---------------- | ----------- | ---- | ------------------------------------- | ---------------------------------------------- |
| `id`             | uuid        | no   | **PK**                                |                                                |
| `transfer_id`    | uuid        | no   | UQ<br>ref → payout-svc `transfers.id` |                                                |
| `beneficiary_id` | uuid        | no   | ref → registry-svc `beneficiaries.id` |                                                |
| `amount`         | bigint      | no   |                                       |                                                |
| `currency`       | text        | no   |                                       |                                                |
| `status`         | text        | no   |                                       | `due`, `sent`, `no_phone`, `refused`, `failed` |
| `provider_id`    | text        | yes  |                                       |                                                |
| `attempts`       | integer     | no   |                                       |                                                |
| `due_at`         | timestamptz | no   |                                       |                                                |
| `created_at`     | timestamptz | no   |                                       |                                                |

## insights-svc

Read models for the dashboards, built only from events and rebuilt by replaying them (§10, ADR-0014). Events can arrive in any order, so nothing has a foreign key.

Also has [`inbox`](#inbox) and [`inbox_aggregate_versions`](#inbox_aggregate_versions).

### insights-svc: ledger_flows

The ledger's lines, summed by what posted them and to which account.

| Column         | Type   | Null | Key                                        | Allowed values |
| -------------- | ------ | ---- | ------------------------------------------ | -------------- |
| `source_type`  | text   | no   | **PK**                                     |                |
| `posting_kind` | text   | no   | **PK**                                     |                |
| `account_code` | text   | no   | **PK**<br>ref → ledger-svc `accounts.code` |                |
| `currency`     | text   | no   | **PK**                                     |                |
| `debits`       | bigint | no   |                                            |                |
| `credits`      | bigint | no   |                                            |                |

- Primary key: (`source_type`, `posting_kind`, `account_code`, `currency`).

### insights-svc: programmes

Which country each programme pays in.

| Column         | Type | Null | Key                                          | Allowed values |
| -------------- | ---- | ---- | -------------------------------------------- | -------------- |
| `programme_id` | uuid | no   | **PK**<br>ref → registry-svc `programmes.id` |                |
| `country`      | text | no   |                                              |                |

### insights-svc: gifts

A gift, and whose it was.

| Column        | Type        | Null | Key                                         | Allowed values |
| ------------- | ----------- | ---- | ------------------------------------------- | -------------- |
| `donation_id` | uuid        | no   | **PK**<br>ref → donation-svc `donations.id` |                |
| `donor_id`    | uuid        | no   | ref → donation-svc `donors.id`              |                |
| `amount`      | bigint      | no   |                                             |                |
| `currency`    | text        | no   |                                             |                |
| `given_at`    | timestamptz | no   |                                             |                |

### insights-svc: gift_allocations

What each programme received of each gift.

| Column          | Type        | Null | Key                                         | Allowed values |
| --------------- | ----------- | ---- | ------------------------------------------- | -------------- |
| `allocation_id` | uuid        | no   | **PK**<br>ref → ledger-svc `allocations.id` |                |
| `donation_id`   | uuid        | no   | **PK**<br>ref → `gifts.donation_id`         |                |
| `programme_id`  | uuid        | no   | ref → `programmes.programme_id`             |                |
| `amount`        | bigint      | no   |                                             |                |
| `currency`      | text        | no   |                                             |                |
| `fund_amount`   | bigint      | no   |                                             |                |
| `allocated_at`  | timestamptz | no   |                                             |                |

- Primary key: (`allocation_id`, `donation_id`).

### insights-svc: allocation_reversals

What went back out of a programme for a refund.

| Column          | Type   | Null | Key                                              | Allowed values |
| --------------- | ------ | ---- | ------------------------------------------------ | -------------- |
| `refund_id`     | uuid   | no   | **PK**<br>ref → donation-svc `refunds.id`        |                |
| `allocation_id` | uuid   | no   | **PK**<br>ref → `gift_allocations.allocation_id` |                |
| `donation_id`   | uuid   | no   | ref → `gifts.donation_id`                        |                |
| `programme_id`  | uuid   | no   | ref → `programmes.programme_id`                  |                |
| `amount`        | bigint | no   |                                                  |                |
| `currency`      | text   | no   |                                                  |                |
| `fund_amount`   | bigint | no   |                                                  |                |

- Primary key: (`refund_id`, `allocation_id`).

### insights-svc: beneficiaries

How far each beneficiary came, and when.

| Column           | Type        | Null | Key                                             | Allowed values |
| ---------------- | ----------- | ---- | ----------------------------------------------- | -------------- |
| `beneficiary_id` | uuid        | no   | **PK**<br>ref → registry-svc `beneficiaries.id` |                |
| `programme_id`   | uuid        | no   | ref → `programmes.programme_id`                 |                |
| `country`        | text        | no   |                                                 |                |
| `status`         | text        | yes  |                                                 |                |
| `version`        | integer     | no   |                                                 |                |
| `censused_at`    | timestamptz | yes  |                                                 |                |
| `enrolled_at`    | timestamptz | yes  |                                                 |                |
| `verified_at`    | timestamptz | yes  |                                                 |                |
| `approved_at`    | timestamptz | yes  |                                                 |                |

### insights-svc: transfers

Each payment, as its newest event has it.

| Column           | Type        | Null | Key                                       | Allowed values |
| ---------------- | ----------- | ---- | ----------------------------------------- | -------------- |
| `transfer_id`    | uuid        | no   | **PK**<br>ref → payout-svc `transfers.id` |                |
| `programme_id`   | uuid        | no   | ref → `programmes.programme_id`           |                |
| `country`        | text        | no   |                                           |                |
| `rail`           | text        | no   |                                           |                |
| `beneficiary_id` | uuid        | no   | ref → `beneficiaries.beneficiary_id`      |                |
| `amount`         | bigint      | no   |                                           |                |
| `currency`       | text        | no   |                                           |                |
| `status`         | text        | no   |                                           |                |
| `version`        | integer     | no   |                                           |                |
| `paid_at`        | timestamptz | yes  |                                           |                |

### insights-svc: fraud_cases

Fraud cases, for counting.

| Column         | Type    | Null | Key                                       | Allowed values |
| -------------- | ------- | ---- | ----------------------------------------- | -------------- |
| `case_id`      | uuid    | no   | **PK**<br>ref → risk-svc `fraud_cases.id` |                |
| `programme_id` | uuid    | no   | ref → `programmes.programme_id`           |                |
| `country`      | text    | no   |                                           |                |
| `subject_type` | text    | no   |                                           |                |
| `status`       | text    | no   |                                           |                |
| `fraud`        | boolean | yes  |                                           |                |
| `fraud_ids`    | uuid[]  | no   |                                           |                |
| `version`      | integer | no   |                                           |                |

### insights-svc: recon_cases

Reconciliation cases, for counting.

| Column       | Type        | Null | Key                                        | Allowed values |
| ------------ | ----------- | ---- | ------------------------------------------ | -------------- |
| `case_id`    | uuid        | no   | **PK**<br>ref → recon-svc `recon_cases.id` |                |
| `kind`       | text        | no   |                                            |                |
| `rail`       | text        | no   |                                            |                |
| `day`        | date        | no   |                                            |                |
| `amount`     | bigint      | no   |                                            |                |
| `currency`   | text        | no   |                                            |                |
| `status`     | text        | no   |                                            |                |
| `due_at`     | timestamptz | no   |                                            |                |
| `resolution` | text        | yes  |                                            |                |
| `version`    | integer     | no   |                                            |                |

### insights-svc: recon_runs

The last match of each rail's day.

| Column       | Type    | Null | Key    | Allowed values |
| ------------ | ------- | ---- | ------ | -------------- |
| `rail`       | text    | no   | **PK** |                |
| `day`        | date    | no   | **PK** |                |
| `items`      | integer | no   |        |                |
| `matched`    | integer | no   |        |                |
| `exceptions` | integer | no   |        |                |
| `version`    | bigint  | no   |        |                |

- Primary key: (`rail`, `day`).

### insights-svc: freshness

One row: when the newest event taken in happened.

| Column          | Type        | Null | Key    | Allowed values |
| --------------- | ----------- | ---- | ------ | -------------- |
| `only_row`      | boolean     | no   | **PK** |                |
| `last_event_at` | timestamptz | no   |        |                |

### insights-svc: generation

One row: the number of the current rebuild.

| Column     | Type    | Null | Key    | Allowed values |
| ---------- | ------- | ---- | ------ | -------------- |
| `only_row` | boolean | no   | **PK** |                |
| `number`   | integer | no   |        |                |

## signin-svc

Donors who sign in by an emailed link (ADR-0008). Secrets are hashes and addresses are encrypted.

Also has [`outbox`](#outbox).

```mermaid
erDiagram
  accounts ||--o{ sessions : "account_id"
  sessions ||--o{ session_secrets : "session_id"
  accounts {
    uuid id PK
  }
  sessions {
    uuid id PK
    uuid account_id FK
  }
  session_secrets {
    text secret_hash PK
    uuid session_id FK
  }
```

### signin-svc: accounts

A donor's account.

| Column         | Type        | Null | Key    | Allowed values |
| -------------- | ----------- | ---- | ------ | -------------- |
| `id`           | uuid        | no   | **PK** |                |
| `email_index`  | text        | no   | UQ     |                |
| `email_sealed` | text        | no   |        |                |
| `created_at`   | timestamptz | no   |        |                |

### signin-svc: links

A sign-in link that was sent. It is matched to an account by `email_index`, because the account may not exist yet.

| Column         | Type        | Null | Key    | Allowed values |
| -------------- | ----------- | ---- | ------ | -------------- |
| `id`           | uuid        | no   | **PK** |                |
| `secret_hash`  | text        | no   | UQ     |                |
| `email_index`  | text        | no   |        |                |
| `email_sealed` | text        | no   |        |                |
| `created_at`   | timestamptz | no   |        |                |
| `expires_at`   | timestamptz | no   |        |                |
| `used_at`      | timestamptz | yes  |        |                |

### signin-svc: sessions

A signed-in session.

| Column       | Type        | Null | Key                    | Allowed values         |
| ------------ | ----------- | ---- | ---------------------- | ---------------------- |
| `id`         | uuid        | no   | **PK**                 |                        |
| `account_id` | uuid        | no   | **FK** → `accounts.id` |                        |
| `created_at` | timestamptz | no   |                        |                        |
| `expires_at` | timestamptz | no   |                        |                        |
| `ended_at`   | timestamptz | yes  |                        |                        |
| `end_reason` | text        | yes  |                        | `signed_out`, `copied` |

### signin-svc: session_secrets

Every secret a session has had. A replaced one that turns up again was copied.

| Column        | Type        | Null | Key                    | Allowed values |
| ------------- | ----------- | ---- | ---------------------- | -------------- |
| `secret_hash` | text        | no   | **PK**                 |                |
| `session_id`  | uuid        | no   | **FK** → `sessions.id` |                |
| `replaced_at` | timestamptz | yes  |                        |                |

- Unique: `(session_id)` where `replaced_at IS NULL`.

## rail-simulator

Stands in for the rails and registers that have no sandbox. Not part of the product; everything in it is made up.

Also has [`outbox`](#outbox).

### rail-simulator: payments

A payment the rail was asked to make.

| Column         | Type        | Null | Key                                                      | Allowed values                                    |
| -------------- | ----------- | ---- | -------------------------------------------------------- | ------------------------------------------------- |
| `rail`         | text        | no   | **PK**                                                   |                                                   |
| `reference`    | uuid        | no   | **PK**<br>ref → payout-svc `transfer_attempts.reference` |                                                   |
| `receipt`      | text        | no   | UQ                                                       |                                                   |
| `amount_minor` | bigint      | no   |                                                          |                                                   |
| `currency`     | text        | no   |                                                          |                                                   |
| `account_name` | text        | no   |                                                          |                                                   |
| `outcome`      | text        | no   |                                                          | `paid`, `insufficient_float`, `account_not_found` |
| `accepted_at`  | timestamptz | no   |                                                          |                                                   |
| `settles_at`   | timestamptz | no   |                                                          |                                                   |

- Primary key: (`rail`, `reference`).

### rail-simulator: callbacks

A callback to send.

| Column      | Type              | Null | Key                        | Allowed values                 |
| ----------- | ----------------- | ---- | -------------------------- | ------------------------------ |
| `id`        | bigint (identity) | no   | **PK**                     |                                |
| `rail`      | text              | no   |                            |                                |
| `reference` | uuid              | no   | ref → `payments.reference` |                                |
| `about`     | text              | no   |                            | `result`, `progress`, `status` |
| `url`       | text              | no   |                            |                                |
| `due_at`    | timestamptz       | no   |                            |                                |
| `sent_at`   | timestamptz       | yes  |                            |                                |

### rail-simulator: rail_settings

How a rail misbehaves, where somebody has changed it.

| Column     | Type    | Null | Key    | Allowed values |
| ---------- | ------- | ---- | ------ | -------------- |
| `rail`     | text    | no   | **PK** |                |
| `settings` | jsonb   | no   |        |                |
| `version`  | integer | no   |        |                |

### rail-simulator: people

A country's made-up register of people.

| Column          | Type | Null | Key    | Allowed values               |
| --------------- | ---- | ---- | ------ | ---------------------------- |
| `country`       | text | no   | **PK** | `KE`, `UG`, `TZ`, `MW`, `BW` |
| `national_id`   | text | no   | **PK** |                              |
| `full_name`     | text | no   |        |                              |
| `date_of_birth` | date | no   |        |                              |

- Primary key: (`country`, `national_id`).

### rail-simulator: account_names

Whose phone or account a number is.

| Column        | Type | Null | Key    | Allowed values |
| ------------- | ---- | ---- | ------ | -------------- |
| `number_hash` | text | no   | **PK** |                |
| `name`        | text | no   |        |                |

### rail-simulator: sim_swaps

When a number was given another SIM card.

| Column        | Type        | Null | Key    | Allowed values |
| ------------- | ----------- | ---- | ------ | -------------- |
| `number_hash` | text        | no   | **PK** |                |
| `swapped_at`  | timestamptz | no   |        |                |
