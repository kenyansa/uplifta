-- Up Migration

-- Null: not looked for yet, so nobody can verify them (KYB-5).
ALTER TABLE beneficiaries ADD COLUMN duplicates_checked_at timestamptz;
ALTER TABLE payout_instruments ADD COLUMN sharing_checked_at timestamptz;
-- Whoever was already past verification stays as they are.
UPDATE beneficiaries SET duplicates_checked_at = now()
  WHERE coalesce(held_from, status) NOT IN ('censused', 'enrolled');
UPDATE payout_instruments i SET sharing_checked_at = now() FROM beneficiaries b
  WHERE b.id = i.beneficiary_id AND (NOT i.active OR b.duplicates_checked_at IS NOT NULL);
CREATE INDEX beneficiaries_unchecked ON beneficiaries (enrolled_at)
  WHERE duplicates_checked_at IS NULL AND enrolled_at IS NOT NULL;
CREATE INDEX payout_instruments_unchecked ON payout_instruments (created_at)
  WHERE sharing_checked_at IS NULL AND active;
CREATE INDEX beneficiaries_cell ON beneficiaries (country, enrolled_cell);
CREATE INDEX beneficiaries_name_token ON beneficiaries (full_name_token);
CREATE INDEX beneficiaries_id_token ON beneficiaries (national_id_token);
CREATE INDEX payout_instruments_token ON payout_instruments (number_token);
CREATE INDEX payout_instruments_agent ON payout_instruments (agent_id, created_at);

-- Who may be the same person as somebody. It decides nothing: people do.
CREATE TABLE duplicate_candidates (
  beneficiary_id uuid NOT NULL REFERENCES beneficiaries (id),
  other_id uuid NOT NULL REFERENCES beneficiaries (id),
  why text NOT NULL CHECK (why IN ('same_national_id', 'same_number', 'similar')),
  score integer CHECK (score BETWEEN 0 AND 100),
  found_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (beneficiary_id, other_id, why),
  CHECK (beneficiary_id <> other_id),
  CHECK ((why = 'similar') = (score IS NOT NULL))
);
CREATE INDEX duplicate_candidates_other ON duplicate_candidates (other_id);

-- Down Migration

DROP TABLE duplicate_candidates;
DROP INDEX payout_instruments_agent, payout_instruments_token, beneficiaries_id_token,
  beneficiaries_name_token, beneficiaries_cell;
ALTER TABLE payout_instruments DROP COLUMN sharing_checked_at;
ALTER TABLE beneficiaries DROP COLUMN duplicates_checked_at;
