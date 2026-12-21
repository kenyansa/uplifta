-- Up Migration
-- What somebody said in a grievance, or of a member of staff (§9.2 KYB-7, D41).
ALTER TABLE tokens DROP CONSTRAINT tokens_kind_check;
ALTER TABLE tokens ADD CONSTRAINT tokens_kind_check CHECK (kind IN (
  'phone', 'account', 'national_id', 'full_name', 'date_of_birth', 'gps',
  'grievance', 'allegation'
));

-- Down Migration
ALTER TABLE tokens DROP CONSTRAINT tokens_kind_check;
ALTER TABLE tokens ADD CONSTRAINT tokens_kind_check
  CHECK (kind IN ('phone', 'account', 'national_id', 'full_name', 'date_of_birth', 'gps'));
