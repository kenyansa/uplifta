-- Up Migration

ALTER TABLE transfer_attempts
  -- When to ask the rail what became of it. Null: no need to.
  ADD COLUMN ask_at timestamptz,
  ADD COLUMN asks integer NOT NULL DEFAULT 0;
CREATE INDEX transfer_attempts_to_ask ON transfer_attempts (rail, ask_at) WHERE ask_at IS NOT NULL;
CREATE INDEX transfer_attempts_accepted ON transfer_attempts (rail, submitted_at)
  WHERE status = 'accepted_by_rail';
UPDATE transfer_attempts SET ask_at = now() WHERE status = 'unknown';

CREATE INDEX transfers_to_review ON transfers (id) WHERE status = 'manual_review';

-- Two people end what the rail could not tell us (ADR-0005): one says what
-- happened and how they know, another agrees.
CREATE TABLE transfer_resolutions (
  id uuid PRIMARY KEY,
  transfer_id uuid NOT NULL REFERENCES transfers (id),
  outcome text NOT NULL CHECK (outcome IN ('paid', 'pay_again', 'not_paid')),
  -- The rail's id of the payment, from its portal or statement.
  rail_id text,
  reason text NOT NULL,
  proposed_by text NOT NULL,
  proposed_at timestamptz NOT NULL DEFAULT now(),
  decision text CHECK (decision IN ('approved', 'rejected')),
  decided_by text,
  decided_at timestamptz,
  CHECK ((outcome = 'paid') = (rail_id IS NOT NULL)),
  CHECK (num_nulls(decision, decided_by, decided_at) IN (0, 3)),
  -- Whoever proposed it may take it back, but never approve it.
  CONSTRAINT resolved_by_two CHECK (decision <> 'approved' OR decided_by <> proposed_by)
);
CREATE UNIQUE INDEX transfer_resolutions_open ON transfer_resolutions (transfer_id)
  WHERE decision IS NULL;

CREATE OR REPLACE FUNCTION check_transfer_step() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> OLD.status AND (OLD.status, NEW.status) NOT IN (
    ('pending', 'held'), ('pending', 'cancelled'), ('pending', 'funds_reserved'),
    ('funds_reserved', 'risk_cleared'), ('funds_reserved', 'failed'),
    ('funds_reserved', 'manual_review'),
    ('risk_cleared', 'submitted'),
    -- The rail never looked at it.
    ('submitted', 'funds_reserved'),
    -- We thought so, but it did.
    ('funds_reserved', 'accepted_by_rail'), ('funds_reserved', 'confirmed'),
    ('submitted', 'accepted_by_rail'), ('submitted', 'unknown'), ('submitted', 'confirmed'),
    ('submitted', 'failed'), ('submitted', 'manual_review'),
    ('accepted_by_rail', 'unknown'), ('accepted_by_rail', 'confirmed'),
    ('accepted_by_rail', 'failed'), ('accepted_by_rail', 'manual_review'),
    ('unknown', 'accepted_by_rail'), ('unknown', 'confirmed'), ('unknown', 'failed'),
    ('unknown', 'manual_review'),
    -- A new attempt, or a person has to look.
    ('failed', 'funds_reserved'), ('failed', 'manual_review'),
    -- Only as two people resolved it: see below.
    ('manual_review', 'confirmed'), ('manual_review', 'funds_reserved'),
    ('manual_review', 'failed')
  ) THEN
    RAISE EXCEPTION 'a transfer cannot go from % to %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'manual_review' AND NEW.status <> OLD.status AND NOT EXISTS (
    SELECT FROM transfer_resolutions r
     WHERE r.transfer_id = NEW.id AND r.decision = 'approved' AND r.decided_at = now()
       AND r.outcome = CASE NEW.status WHEN 'confirmed' THEN 'paid'
                                       WHEN 'funds_reserved' THEN 'pay_again'
                                       ELSE 'not_paid' END
  ) THEN
    RAISE EXCEPTION 'two people have to end a review' USING ERRCODE = 'check_violation';
  END IF;
  -- A new attempt only after the last one certainly failed, and nothing was
  -- ever paid for this transfer.
  IF NEW.status = 'funds_reserved' AND OLD.status IN ('failed', 'manual_review') AND EXISTS (
    SELECT FROM transfer_attempts a WHERE a.transfer_id = NEW.id
       AND (a.status NOT IN ('failed', 'queued') OR a.rail_id IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'a transfer that may have been paid is not paid again'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- Down Migration

-- What a review ended cannot be undone, so only the new parts go.
DROP TABLE transfer_resolutions;
DROP INDEX transfers_to_review, transfer_attempts_to_ask, transfer_attempts_accepted;
ALTER TABLE transfer_attempts DROP COLUMN ask_at, DROP COLUMN asks;
CREATE OR REPLACE FUNCTION check_transfer_step() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> OLD.status AND (OLD.status, NEW.status) NOT IN (
    ('pending', 'held'), ('pending', 'cancelled'), ('pending', 'funds_reserved'),
    ('funds_reserved', 'risk_cleared'), ('funds_reserved', 'failed'),
    ('funds_reserved', 'manual_review'), ('risk_cleared', 'submitted'),
    ('submitted', 'funds_reserved'), ('funds_reserved', 'accepted_by_rail'),
    ('funds_reserved', 'confirmed'), ('submitted', 'accepted_by_rail'),
    ('submitted', 'unknown'), ('submitted', 'confirmed'), ('submitted', 'failed'),
    ('submitted', 'manual_review'), ('accepted_by_rail', 'unknown'),
    ('accepted_by_rail', 'confirmed'), ('accepted_by_rail', 'failed'),
    ('accepted_by_rail', 'manual_review'), ('unknown', 'accepted_by_rail'),
    ('unknown', 'confirmed'), ('unknown', 'failed'), ('unknown', 'manual_review'),
    ('failed', 'manual_review')
  ) THEN
    RAISE EXCEPTION 'a transfer cannot go from % to %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
