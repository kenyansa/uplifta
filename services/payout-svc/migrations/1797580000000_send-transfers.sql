-- Up Migration

-- The saga of one payment (§8.2).
ALTER TABLE transfers DROP CONSTRAINT transfers_status_check;
ALTER TABLE transfers
  ADD CONSTRAINT transfers_status_check CHECK (status IN (
    'pending', 'held', 'cancelled', 'funds_reserved', 'risk_cleared', 'submitted',
    'accepted_by_rail', 'unknown', 'confirmed', 'failed', 'manual_review')),
  ADD COLUMN version integer NOT NULL DEFAULT 1,
  -- Why it failed, or why a person must look at it.
  ADD COLUMN reason text,
  ADD CHECK (status NOT IN ('failed', 'manual_review') OR reason IS NOT NULL);
CREATE INDEX transfers_to_send ON transfers (rail, id) WHERE status = 'pending';

-- The last line of defence: a payment takes no short cut, and one that was
-- confirmed stays so.
CREATE FUNCTION check_transfer_step() RETURNS trigger LANGUAGE plpgsql AS $$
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
    -- The rail paid after all.
    ('failed', 'manual_review')
  ) THEN
    RAISE EXCEPTION 'a transfer cannot go from % to %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER check_transfer_step BEFORE UPDATE ON transfers
  FOR EACH ROW EXECUTE FUNCTION check_transfer_step();

-- Each try to pay a transfer. Saved before the rail hears of it (ADR-0005).
-- Those that are queued are also the outbox of commands for RabbitMQ.
CREATE TABLE transfer_attempts (
  id uuid PRIMARY KEY,
  transfer_id uuid NOT NULL REFERENCES transfers (id),
  number integer NOT NULL CHECK (number > 0),
  rail text NOT NULL,
  -- What the rail knows it by. A version 4 UUID, because MTN takes no other.
  reference uuid NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued', 'submitted', 'accepted_by_rail', 'unknown', 'confirmed', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- When its command went to RabbitMQ. Null: it has to be sent, again.
  published_at timestamptz,
  -- Not before this.
  due_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz,
  ended_at timestamptz,
  -- The rail's id of the payment.
  rail_id text,
  failure_code text,
  UNIQUE (transfer_id, number),
  -- One payment by the rail belongs to one attempt.
  UNIQUE (rail, rail_id),
  CHECK (status <> 'confirmed' OR rail_id IS NOT NULL),
  CHECK (status <> 'failed' OR failure_code IS NOT NULL),
  CHECK (status NOT IN ('submitted', 'accepted_by_rail', 'unknown') OR submitted_at IS NOT NULL)
);
-- Never two at a time, and none after one that paid.
CREATE UNIQUE INDEX transfer_attempts_live ON transfer_attempts (transfer_id)
  WHERE status <> 'failed';
CREATE INDEX transfer_attempts_queued ON transfer_attempts (rail, due_at) WHERE status = 'queued';
CREATE INDEX transfer_attempts_sent ON transfer_attempts (submitted_at) WHERE status = 'submitted';

CREATE FUNCTION keep_ended_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('confirmed', 'failed') AND NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'an attempt that has ended stays so' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER keep_ended_attempt BEFORE UPDATE ON transfer_attempts
  FOR EACH ROW EXECUTE FUNCTION keep_ended_attempt();

-- Kill switches (§5.7). A row that is not lifted stops all new payments of
-- its programme, country or rail.
CREATE TABLE payout_stops (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('programme', 'country', 'rail')),
  subject text NOT NULL,
  reason text NOT NULL,
  stopped_by text NOT NULL,
  stopped_at timestamptz NOT NULL DEFAULT now(),
  lifted_by text,
  lifted_at timestamptz,
  lift_reason text,
  CHECK (num_nulls(lifted_by, lifted_at, lift_reason) IN (0, 3))
);
CREATE UNIQUE INDEX payout_stops_active ON payout_stops (kind, subject) WHERE lifted_at IS NULL;

-- Down Migration

DROP TABLE payout_stops, transfer_attempts;
DROP FUNCTION keep_ended_attempt;
DROP TRIGGER check_transfer_step ON transfers;
DROP FUNCTION check_transfer_step;
DROP INDEX transfers_to_send;
ALTER TABLE transfers DROP COLUMN version, DROP COLUMN reason;
ALTER TABLE transfers DROP CONSTRAINT transfers_status_check;
ALTER TABLE transfers ADD CONSTRAINT transfers_status_check
  CHECK (status IN ('pending', 'held', 'cancelled'));
