-- Up Migration

-- Officers' phones (§9.3). Each has a key pair of its own, made on the phone;
-- we have only the public half, so only the phone can sign what it sends.
CREATE TABLE devices (
  id uuid PRIMARY KEY,
  officer_id text NOT NULL,
  -- ECDSA P-256, as base64 of its DER form.
  public_key text NOT NULL UNIQUE,
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  status text NOT NULL CHECK (status IN ('active', 'revoked')),
  -- The highest number it gave a record so far.
  last_seq bigint NOT NULL DEFAULT 0,
  -- How far its clock was ahead of ours when it last sent anything.
  clock_ahead_ms bigint NOT NULL DEFAULT 0,
  registered_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  revoked_by text,
  revoke_reason text,
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL AND revoked_by IS NOT NULL))
);
CREATE INDEX devices_officer ON devices (officer_id, status);

-- A record from a phone, by the phone's own id for it: a household's or an
-- enrollment's. What it says is in the vault; here is which change came last.
CREATE TABLE field_records (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('household', 'enrollment')),
  programme_id uuid NOT NULL REFERENCES programmes (id),
  beneficiary_id uuid NOT NULL,
  -- Whoever sent it first: only they may change it.
  officer_id text NOT NULL,
  -- The last change that was applied. 0: none yet.
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  -- A change being applied now. Another waits until it is done.
  applying uuid,
  applying_since timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((applying IS NULL) = (applying_since IS NULL))
);
CREATE INDEX field_records_officer ON field_records (officer_id);

-- Every change to a record that a phone sent, signed by it.
CREATE TABLE record_revisions (
  id uuid PRIMARY KEY,
  record_id uuid NOT NULL REFERENCES field_records (id),
  device_id uuid NOT NULL REFERENCES devices (id),
  seq bigint NOT NULL CHECK (seq > 0),
  officer_id text NOT NULL,
  -- The revision the phone knew when it was made.
  base_revision integer NOT NULL CHECK (base_revision >= 0),
  -- Which revision it became, once applied.
  revision integer CHECK (revision > 0),
  payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  -- The record as it came, kept by the vault (ADR-0010).
  payload_token text NOT NULL UNIQUE CHECK (payload_token ~ '^tok_file_[0-9a-f]{32}$'),
  signature text NOT NULL,
  -- By the phone's clock, and set right by how far that was ahead.
  recorded_at timestamptz NOT NULL,
  recorded_at_ours timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL CHECK (state IN ('received', 'applied', 'held', 'discarded')),
  -- Why a person has to decide about it.
  hold_reason text CHECK (hold_reason IN ('conflict', 'quarantined', 'refused', 'late_correction')),
  problem text CHECK (problem ~ '^[a-z_]{3,60}$'),
  decided_by text,
  decided_at timestamptz,
  decision_reason text,
  UNIQUE (device_id, seq),
  UNIQUE (record_id, revision),
  CHECK ((state = 'applied') = (revision IS NOT NULL)),
  -- Why it was held stays, also once a person has decided.
  CHECK (state <> 'held' OR hold_reason IS NOT NULL),
  CHECK (state <> 'discarded' OR decided_by IS NOT NULL)
);
CREATE INDEX record_revisions_held ON record_revisions (received_at) WHERE state = 'held';
CREATE INDEX record_revisions_received ON record_revisions (received_at)
  WHERE state = 'received';

-- Photos and consent evidence a phone sends, by the phone's own id for each.
CREATE TABLE field_files (
  id uuid PRIMARY KEY,
  device_id uuid NOT NULL REFERENCES devices (id),
  officer_id text NOT NULL,
  programme_id uuid NOT NULL REFERENCES programmes (id),
  kind text NOT NULL CHECK (kind IN ('photo', 'consent_evidence')),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size integer NOT NULL CHECK (size > 0),
  token text NOT NULL UNIQUE CHECK (token ~ '^tok_file_[0-9a-f]{32}$'),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Which files a change of a record names. They may come before it or after.
CREATE TABLE record_files (
  revision_id uuid NOT NULL REFERENCES record_revisions (id),
  role text NOT NULL CHECK (role IN ('photo', 'consent_evidence')),
  file_id uuid NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (revision_id, role)
);
CREATE INDEX record_files_file ON record_files (file_id);

-- Somebody's photo, once both it and the record it belongs to are here.
CREATE TABLE beneficiary_photos (
  file_id uuid NOT NULL REFERENCES field_files (id),
  beneficiary_id uuid NOT NULL REFERENCES beneficiaries (id),
  token text NOT NULL,
  checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (file_id, beneficiary_id)
);
CREATE INDEX beneficiary_photos_token ON beneficiary_photos (token);
CREATE INDEX beneficiary_photos_unchecked ON beneficiary_photos (created_at)
  WHERE checked_at IS NULL;

ALTER TABLE consents ADD COLUMN evidence_token text CHECK (evidence_token ~ '^tok_file_[0-9a-f]{32}$');
ALTER TABLE beneficiaries
  -- When they were enrolled by the phone's clock, set right (§9.4 odd hours).
  ADD COLUMN enrollment_recorded_at timestamptz,
  -- The last correction applied to them: the same one again changes nothing.
  ADD COLUMN corrected_by uuid;

-- What phones are told when they ask (§9.3 down). In order of the transaction
-- that wrote it: whoever reads it takes only what was committed before every
-- transaction that is still open, so nothing written later can fall behind a
-- cursor (src/feed.ts).
CREATE TABLE sync_feed (
  position bigserial PRIMARY KEY,
  txid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  -- Null: for every officer who may see the programme.
  officer_id text,
  topic text NOT NULL CHECK (topic IN ('programme', 'person', 'record')),
  subject uuid NOT NULL,
  written_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sync_feed_order ON sync_feed (txid, position);

CREATE FUNCTION feed_person() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO sync_feed (officer_id, topic, subject)
  SELECT DISTINCT who, 'person', NEW.id FROM (
    SELECT NEW.enrolled_by AS who
    UNION SELECT recorded_by FROM households WHERE id = NEW.household_id) officers
   WHERE who IS NOT NULL;
  RETURN NULL;
END $$;
CREATE TRIGGER beneficiaries_feed AFTER INSERT OR UPDATE ON beneficiaries
  FOR EACH ROW EXECUTE FUNCTION feed_person();

-- Each table's own column: a record has only the fields of its table.
CREATE FUNCTION feed_programme() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO sync_feed (topic, subject) VALUES ('programme', NEW.id);
  RETURN NULL;
END $$;
CREATE FUNCTION feed_area() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO sync_feed (topic, subject) VALUES ('programme', NEW.programme_id);
  RETURN NULL;
END $$;
CREATE TRIGGER programmes_feed AFTER INSERT OR UPDATE ON programmes
  FOR EACH ROW EXECUTE FUNCTION feed_programme();
CREATE TRIGGER programme_areas_feed AFTER INSERT OR UPDATE ON programme_areas
  FOR EACH ROW EXECUTE FUNCTION feed_area();

CREATE FUNCTION feed_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO sync_feed (officer_id, topic, subject) VALUES (NEW.officer_id, 'record', NEW.record_id);
  RETURN NULL;
END $$;
CREATE TRIGGER record_revisions_feed AFTER INSERT OR UPDATE OF state ON record_revisions
  FOR EACH ROW EXECUTE FUNCTION feed_record();

-- Down Migration

DROP TRIGGER record_revisions_feed ON record_revisions;
DROP FUNCTION feed_record();
DROP TRIGGER programme_areas_feed ON programme_areas;
DROP FUNCTION feed_area();
DROP TRIGGER programmes_feed ON programmes;
DROP FUNCTION feed_programme();
DROP TRIGGER beneficiaries_feed ON beneficiaries;
DROP FUNCTION feed_person();
DROP TABLE sync_feed;
ALTER TABLE beneficiaries DROP COLUMN corrected_by, DROP COLUMN enrollment_recorded_at;
ALTER TABLE consents DROP COLUMN evidence_token;
DROP TABLE beneficiary_photos;
DROP TABLE record_files;
DROP TABLE field_files;
DROP TABLE record_revisions;
DROP TABLE field_records;
DROP TABLE devices;
