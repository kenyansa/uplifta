-- Up Migration

-- When the carrier last gave this number another SIM card, if it said so (§9.4).
ALTER TABLE payout_instruments ADD COLUMN sim_swapped_at timestamptz;
CREATE INDEX beneficiaries_officer_cell ON beneficiaries (enrolled_by, enrolled_cell);

-- Down Migration

DROP INDEX beneficiaries_officer_cell;
ALTER TABLE payout_instruments DROP COLUMN sim_swapped_at;
