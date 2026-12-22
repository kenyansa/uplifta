-- Up Migration
-- Insights' read models (§10, ADR-0014): built only from events, and dropped
-- and built again by replaying them. Ids, statuses, counts and money; no
-- personal data. Every row comes out the same whatever order the events
-- arrive in: news replaces older news by its version, firsts are kept by
-- the earliest time, and the ledger's lines are only ever added (once each,
-- by the inbox).

-- The ledger's lines, summed by what posted them and to which account (D44).
CREATE TABLE ledger_flows (
  source_type  text NOT NULL,
  posting_kind text NOT NULL,
  account_code text NOT NULL,
  currency     text NOT NULL,
  debits       bigint NOT NULL DEFAULT 0 CHECK (debits >= 0),
  credits      bigint NOT NULL DEFAULT 0 CHECK (credits >= 0),
  PRIMARY KEY (source_type, posting_kind, account_code, currency)
);

-- Which country each programme pays in.
CREATE TABLE programmes (
  programme_id uuid PRIMARY KEY,
  country      text NOT NULL
);

-- A gift, and whose it was, so that a donor is told only of their own.
CREATE TABLE gifts (
  donation_id uuid PRIMARY KEY,
  donor_id    uuid NOT NULL,
  amount      bigint NOT NULL CHECK (amount > 0),
  currency    text NOT NULL,
  given_at    timestamptz NOT NULL
);
CREATE INDEX gifts_donor ON gifts (donor_id);

-- What each programme received of each gift, in the gift's currency and in dollars.
CREATE TABLE gift_allocations (
  allocation_id uuid NOT NULL,
  donation_id   uuid NOT NULL,
  programme_id  uuid NOT NULL,
  amount        bigint NOT NULL CHECK (amount > 0),
  currency      text NOT NULL,
  fund_amount   bigint NOT NULL CHECK (fund_amount >= 0),
  allocated_at  timestamptz NOT NULL,
  PRIMARY KEY (allocation_id, donation_id)
);
CREATE INDEX gift_allocations_donation ON gift_allocations (donation_id);

-- What went back out of a programme, for a refund before it was paid out.
CREATE TABLE allocation_reversals (
  refund_id     uuid NOT NULL,
  allocation_id uuid NOT NULL,
  donation_id   uuid NOT NULL,
  programme_id  uuid NOT NULL,
  amount        bigint NOT NULL CHECK (amount > 0),
  currency      text NOT NULL,
  fund_amount   bigint NOT NULL CHECK (fund_amount >= 0),
  PRIMARY KEY (refund_id, allocation_id)
);

-- Each beneficiary: the furthest they came, and when they first got to each stage.
CREATE TABLE beneficiaries (
  beneficiary_id uuid PRIMARY KEY,
  programme_id   uuid NOT NULL,
  country        text NOT NULL,
  -- As the newest registry.beneficiary_changed has it; null before one came.
  status         text,
  version        integer NOT NULL DEFAULT 0,
  censused_at    timestamptz,
  enrolled_at    timestamptz,
  verified_at    timestamptz,
  approved_at    timestamptz
);
CREATE INDEX beneficiaries_programme ON beneficiaries (programme_id);

-- Each payment, as its newest news has it.
CREATE TABLE transfers (
  transfer_id    uuid PRIMARY KEY,
  programme_id   uuid NOT NULL,
  country        text NOT NULL,
  rail           text NOT NULL,
  beneficiary_id uuid NOT NULL,
  amount         bigint NOT NULL CHECK (amount > 0),
  currency       text NOT NULL,
  status         text NOT NULL,
  version        integer NOT NULL,
  -- When we first heard it was paid.
  paid_at        timestamptz
);
CREATE INDEX transfers_beneficiary ON transfers (beneficiary_id);
CREATE INDEX transfers_programme ON transfers (programme_id);

-- Fraud cases (D45), and who in them was found to be fraud.
CREATE TABLE fraud_cases (
  case_id      uuid PRIMARY KEY,
  programme_id uuid NOT NULL,
  country      text NOT NULL,
  subject_type text NOT NULL,
  status       text NOT NULL,
  fraud        boolean,
  fraud_ids    uuid[] NOT NULL,
  version      integer NOT NULL
);

-- Reconciliation cases (D45).
CREATE TABLE recon_cases (
  case_id    uuid PRIMARY KEY,
  kind       text NOT NULL,
  rail       text NOT NULL,
  day        date NOT NULL,
  amount     bigint NOT NULL CHECK (amount > 0),
  currency   text NOT NULL,
  status     text NOT NULL,
  due_at     timestamptz NOT NULL,
  resolution text,
  version    integer NOT NULL
);

-- The last match of each rail's day (D45).
CREATE TABLE recon_runs (
  rail       text NOT NULL,
  day        date NOT NULL,
  items      integer NOT NULL CHECK (items >= 0),
  matched    integer NOT NULL CHECK (matched >= 0 AND matched <= items),
  exceptions integer NOT NULL CHECK (exceptions >= 0),
  version    bigint NOT NULL,
  PRIMARY KEY (rail, day)
);

-- When the newest event that Insights has taken in happened.
CREATE TABLE freshness (
  only_row      boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  last_event_at timestamptz NOT NULL
);

-- Each rebuild reads every topic again from the start, as a consumer group
-- of its own (ADR-0014). Never emptied by a rebuild.
CREATE TABLE generation (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  number   integer NOT NULL CHECK (number >= 1)
);
INSERT INTO generation (number) VALUES (1);

-- Down Migration
DROP TABLE generation, freshness, recon_runs, recon_cases, fraud_cases, transfers, beneficiaries,
  allocation_reversals, gift_allocations, gifts, programmes, ledger_flows;
