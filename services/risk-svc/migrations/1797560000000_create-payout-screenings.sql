-- Up Migration
-- Payout batches are screened in parts (spec §9.4). Only whom we held back is kept.

CREATE TABLE payout_screenings (
  -- The asker's id for the question, so that asking twice gives one answer.
  id           uuid PRIMARY KEY,
  batch_id     uuid NOT NULL,
  programme_id uuid NOT NULL,
  amount       bigint NOT NULL CHECK (amount > 0),
  currency     text NOT NULL,
  payees       integer NOT NULL CHECK (payees > 0),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payout_screenings_batch ON payout_screenings (batch_id);

CREATE TABLE payout_holds (
  screening_id   uuid NOT NULL REFERENCES payout_screenings (id),
  transfer_id    uuid NOT NULL,
  beneficiary_id uuid NOT NULL,
  rules          text[] NOT NULL CHECK (cardinality(rules) > 0),
  PRIMARY KEY (screening_id, transfer_id)
);
CREATE INDEX payout_holds_beneficiary ON payout_holds (beneficiary_id);

-- Down Migration
DROP TABLE payout_holds, payout_screenings;
