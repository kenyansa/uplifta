-- Up Migration
-- recon-svc's own copy of two of the three sides of every payment (§8.5,
-- ADR-0012): what payout-svc says of it, and what the ledger booked. Built
-- from their events; nothing here is read from their databases.

-- A payment, as its latest news has it.
CREATE TABLE payments (
  transfer_id  uuid PRIMARY KEY,
  batch_id     uuid NOT NULL,
  programme_id uuid NOT NULL,
  country      text NOT NULL,
  rail         text NOT NULL,
  amount       bigint NOT NULL CHECK (amount > 0),
  currency     text NOT NULL,
  status       text NOT NULL,
  -- The payment's aggregate_version, so that old news never undoes new.
  version      integer NOT NULL,
  changed_at   timestamptz NOT NULL
);

-- Each try at paying it, by the reference it went with.
CREATE TABLE payment_attempts (
  attempt_id   uuid PRIMARY KEY,
  transfer_id  uuid NOT NULL REFERENCES payments (transfer_id),
  number       integer NOT NULL,
  reference    uuid NOT NULL UNIQUE,
  status       text NOT NULL,
  rail_id      text,
  -- When we first heard that it was paid; a statement may say another time.
  confirmed_at timestamptz,
  UNIQUE (transfer_id, number)
);
CREATE INDEX payment_attempts_confirmed ON payment_attempts (confirmed_at)
  WHERE confirmed_at IS NOT NULL;

-- How the ledger closed an attempt's reservation: paid from the rail's float,
-- or released back to the programme. One entry each, as the ledger allows.
CREATE TABLE ledger_closings (
  attempt_id uuid PRIMARY KEY,
  entry_id   uuid NOT NULL UNIQUE,
  kind       text NOT NULL CHECK (kind IN ('paid', 'released')),
  -- What left the rail's float, in its own currency; null when released.
  rail       text,
  amount     bigint CHECK (amount > 0),
  currency   text,
  posted_at  timestamptz NOT NULL,
  CHECK ((kind = 'paid') = (amount IS NOT NULL AND rail IS NOT NULL))
);

-- Down Migration
DROP TABLE ledger_closings;
DROP TABLE payment_attempts;
DROP TABLE payments;
