-- Up Migration
-- What we asked risk-svc about a gift (spec §6.3). Written before we ask, so a
-- question whose answer was lost is asked again under the same id.

CREATE TABLE screenings (
  id          uuid PRIMARY KEY,
  donation_id uuid NOT NULL REFERENCES donations (id),
  stage       text NOT NULL CHECK (stage IN ('gift', 'payment')),
  -- Keyed hashes, kept only until there is an answer.
  network     text,
  email       text,
  instrument  text,
  -- Empty while there is no answer.
  outcome     text CHECK (outcome IN ('allow', 'verify', 'block')),
  -- Set when the gift went ahead without an answer: when to ask again (§5.7).
  check_after timestamptz,
  checks      int NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (outcome IS NULL OR (network IS NULL AND email IS NULL AND instrument IS NULL)),
  CHECK (outcome IS NULL OR check_after IS NULL)
);
CREATE INDEX screenings_donation ON screenings (donation_id, stage, created_at);
CREATE INDEX screenings_due ON screenings (check_after) WHERE check_after IS NOT NULL;

-- Down Migration
DROP TABLE screenings;
