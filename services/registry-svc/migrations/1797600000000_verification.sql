-- Up Migration

ALTER TABLE programmes
  -- Of those who pass, how many in a hundred somebody independent calls (KYB-4).
  ADD COLUMN back_check_percent integer NOT NULL DEFAULT 10
    CHECK (back_check_percent BETWEEN 1 AND 100),
  -- How alike names have to be, from 0 to 100.
  ADD COLUMN min_name_score integer NOT NULL DEFAULT 85
    CHECK (min_name_score BETWEEN 70 AND 100);

ALTER TABLE beneficiaries ADD COLUMN verified_by text, ADD COLUMN verified_at timestamptz;

-- Whose account it is, by the rail. Null: older than this check.
ALTER TABLE payout_instruments
  ADD COLUMN name_check text CHECK (name_check IN
    ('match', 'mismatch', 'no_account', 'not_supported', 'unavailable')),
  ADD COLUMN name_score integer CHECK (name_score BETWEEN 0 AND 100);

-- What the national ID register said, each time it was asked.
CREATE TABLE id_checks (
  id uuid PRIMARY KEY,
  beneficiary_id uuid NOT NULL REFERENCES beneficiaries (id),
  checked_by text NOT NULL,
  found boolean NOT NULL,
  name_score integer CHECK (name_score BETWEEN 0 AND 100),
  birth_date_matches boolean,
  checked_at timestamptz NOT NULL DEFAULT now(),
  CHECK (found = (name_score IS NOT NULL) AND found = (birth_date_matches IS NOT NULL))
);
CREATE INDEX id_checks_beneficiary ON id_checks (beneficiary_id, checked_at);

-- A call by somebody who had nothing to do with them.
CREATE TABLE back_checks (
  id uuid PRIMARY KEY,
  beneficiary_id uuid NOT NULL REFERENCES beneficiaries (id),
  why text NOT NULL CHECK (why IN ('sample', 'review')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'confirmed', 'not_confirmed')),
  attempts integer NOT NULL DEFAULT 0,
  done_by text,
  done_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'open') = (done_by IS NULL) AND (done_by IS NULL) = (done_at IS NULL))
);
CREATE UNIQUE INDEX back_checks_open ON back_checks (beneficiary_id) WHERE status = 'open';
CREATE INDEX back_checks_beneficiary ON back_checks (beneficiary_id);

-- Whoever waits for a person already is to be called too.
INSERT INTO back_checks (id, beneficiary_id, why)
  SELECT gen_random_uuid(), b.id, 'review' FROM beneficiaries b
   WHERE b.status IN ('on_hold', 'flagged') AND EXISTS (
     SELECT FROM review_reasons r
      WHERE r.beneficiary_id = b.id AND r.closed_at IS NULL AND r.reason <> 'held_by_staff');

-- Down Migration

DROP TABLE back_checks;
DROP TABLE id_checks;
ALTER TABLE payout_instruments DROP COLUMN name_check, DROP COLUMN name_score;
ALTER TABLE beneficiaries DROP COLUMN verified_by, DROP COLUMN verified_at;
ALTER TABLE programmes DROP COLUMN back_check_percent, DROP COLUMN min_name_score;
