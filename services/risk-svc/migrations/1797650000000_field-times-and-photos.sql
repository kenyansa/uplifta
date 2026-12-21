-- Up Migration

-- When an enrollment was done, by the phone's clock set right (§9.3). Null:
-- not from a phone, and then when it reached the registry is all there is.
ALTER TABLE enrollments ADD COLUMN recorded_at timestamptz;

-- Whom else somebody's photo is of (§9.4). Ids only: the photos are in the vault.
CREATE TABLE photos (
  beneficiary_id uuid PRIMARY KEY,
  same_photo     uuid[] NOT NULL,
  checked_at     timestamptz NOT NULL
);

-- Down Migration

DROP TABLE photos;
ALTER TABLE enrollments DROP COLUMN recorded_at;
