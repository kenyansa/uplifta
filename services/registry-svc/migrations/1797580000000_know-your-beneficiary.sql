-- Up Migration

-- Where a programme works, and from when people know about it (§9.2 KYB-1).
ALTER TABLE programmes
  ADD COLUMN template text NOT NULL DEFAULT 'standard'
    CHECK (template IN ('standard', 'emergency')),
  ADD COLUMN announced_at timestamptz;

-- A village or so, as H3 cells.
CREATE TABLE programme_areas (
  id uuid PRIMARY KEY,
  programme_id uuid NOT NULL REFERENCES programmes (id),
  name text NOT NULL CHECK (length(name) BETWEEN 3 AND 100),
  cells text[] NOT NULL CHECK (cardinality(cells) BETWEEN 1 AND 1000),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX programme_areas_name ON programme_areas (programme_id, lower(name));

-- The census. Where exactly a house stands is in the vault; its cell, about a
-- tenth of a square kilometre, is not.
CREATE TABLE households (
  id uuid PRIMARY KEY,
  programme_id uuid NOT NULL,
  country text NOT NULL,
  location_token text NOT NULL UNIQUE CHECK (location_token ~ '^tok_gps_[0-9a-f]{32}$'),
  cell text NOT NULL CHECK (cell ~ '^89[0-9a-f]{13}$'),
  -- Null: outside every target area.
  area_id uuid REFERENCES programme_areas (id),
  members integer NOT NULL CHECK (members BETWEEN 1 AND 50),
  -- Counted once people knew what it was for.
  after_announcement boolean NOT NULL,
  recorded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (programme_id, country) REFERENCES programmes (id, country),
  UNIQUE (id, programme_id)
);
CREATE INDEX households_programme ON households (programme_id, id);

ALTER TABLE beneficiaries
  ALTER COLUMN national_id_token DROP NOT NULL,
  ALTER COLUMN date_of_birth_token DROP NOT NULL,
  ADD COLUMN household_id uuid UNIQUE,
  ADD COLUMN enrollment_id uuid UNIQUE,
  ADD COLUMN enrolled_by text,
  ADD COLUMN enrolled_at timestamptz,
  ADD COLUMN enrolled_location_token text UNIQUE
    CHECK (enrolled_location_token ~ '^tok_gps_[0-9a-f]{32}$'),
  ADD COLUMN enrolled_cell text CHECK (enrolled_cell ~ '^89[0-9a-f]{13}$'),
  -- What they take to the agent. It names them, and proves nothing.
  ADD COLUMN registration_code text UNIQUE CHECK (registration_code ~ '^[A-Z2-9]{8}$'),
  -- Where somebody on hold or flagged goes back to.
  ADD COLUMN held_from text CHECK (held_from IN
    ('censused', 'enrolled', 'verified', 'eligible', 'approved', 'active')),
  ADD FOREIGN KEY (household_id, programme_id) REFERENCES households (id, programme_id),
  -- Nobody gets past the census without their ID number and birth date.
  ADD CHECK (status IN ('censused', 'on_hold', 'flagged', 'rejected', 'withdrawn')
    OR (national_id_token IS NOT NULL AND date_of_birth_token IS NOT NULL));

-- Given before anything about them was collected (KYB-2).
CREATE TABLE consents (
  beneficiary_id uuid PRIMARY KEY REFERENCES beneficiaries (id),
  language text NOT NULL CHECK (language ~ '^[a-z]{2}$'),
  method text NOT NULL CHECK (method IN ('signature', 'audio')),
  -- Which text was read to them.
  statement text NOT NULL CHECK (length(statement) BETWEEN 1 AND 50),
  -- Of the signature or the recording, which the device keeps until it is uploaded.
  evidence_sha256 text NOT NULL CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
  given_at timestamptz NOT NULL,
  recorded_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

-- Why somebody is on hold or flagged. They go on once every one is closed.
CREATE TABLE review_reasons (
  id uuid PRIMARY KEY,
  beneficiary_id uuid NOT NULL REFERENCES beneficiaries (id),
  reason text NOT NULL CHECK (reason ~ '^[a-z_]{3,40}$'),
  -- What it is about, if not the person as a whole: a payout number's id.
  subject text NOT NULL DEFAULT '',
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  closed_by text,
  CHECK ((closed_at IS NULL) = (closed_by IS NULL))
);
CREATE UNIQUE INDEX review_reasons_open ON review_reasons (beneficiary_id, reason, subject)
  WHERE closed_at IS NULL;

-- Shops where people register their phone or account. Not our staff: each signs
-- with its own key, and we have only the public half (KYB-3).
CREATE TABLE agents (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9-]{2,49}$'),
  country text NOT NULL CHECK (country IN ('KE', 'UG', 'TZ', 'MW', 'BW')),
  public_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed', 'approved', 'suspended')),
  proposed_by text NOT NULL,
  approved_by text,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- One person alone could be an agent of their own making.
  CHECK (approved_by IS DISTINCT FROM proposed_by),
  CHECK (status <> 'approved' OR approved_by IS NOT NULL),
  UNIQUE (id, country)
);
-- NOT VALID: the demo's first numbers are older than this table.
ALTER TABLE payout_instruments
  ADD CONSTRAINT payout_instruments_agent FOREIGN KEY (agent_id, country)
    REFERENCES agents (id, country) NOT VALID;

-- Down Migration

ALTER TABLE payout_instruments DROP CONSTRAINT payout_instruments_agent;
DROP TABLE agents;
DROP TABLE review_reasons;
DROP TABLE consents;
DELETE FROM payout_instruments WHERE beneficiary_id IN
  (SELECT id FROM beneficiaries WHERE national_id_token IS NULL OR date_of_birth_token IS NULL);
DELETE FROM beneficiaries WHERE national_id_token IS NULL OR date_of_birth_token IS NULL;
ALTER TABLE beneficiaries
  DROP COLUMN household_id, DROP COLUMN enrollment_id, DROP COLUMN enrolled_by,
  DROP COLUMN enrolled_at, DROP COLUMN enrolled_location_token, DROP COLUMN enrolled_cell,
  DROP COLUMN registration_code, DROP COLUMN held_from,
  ALTER COLUMN national_id_token SET NOT NULL,
  ALTER COLUMN date_of_birth_token SET NOT NULL;
DROP TABLE households;
DROP TABLE programme_areas;
ALTER TABLE programmes DROP COLUMN template, DROP COLUMN announced_at;
