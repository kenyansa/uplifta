-- Up Migration

-- How a payment ends in the books: `booked`, or, given up, `reserve_released`.
ALTER TABLE transfers DROP CONSTRAINT transfers_status_check;
ALTER TABLE transfers
  ADD CONSTRAINT transfers_status_check CHECK (status IN (
    'pending', 'held', 'cancelled', 'funds_reserved', 'risk_cleared', 'submitted',
    'accepted_by_rail', 'unknown', 'confirmed', 'failed', 'manual_review', 'booked',
    'reserve_released')),
  -- Why the ledger refused, and when to ask it again.
  ADD COLUMN booking_problem text,
  ADD COLUMN book_after timestamptz;
CREATE INDEX transfers_to_book ON transfers (id)
  WHERE status = 'confirmed' OR (status = 'failed' AND reason = 'resolved_not_paid');
CREATE INDEX transfers_open ON transfers (batch_id)
  WHERE status NOT IN ('booked', 'reserve_released', 'held', 'cancelled');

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
    ('manual_review', 'failed'),
    -- The ledger has booked how it ended.
    ('confirmed', 'booked'), ('failed', 'reserve_released')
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
  IF NEW.status = 'booked' AND OLD.status <> NEW.status AND NOT EXISTS (
    SELECT FROM transfer_attempts a WHERE a.transfer_id = NEW.id AND a.rail_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'nothing was paid' USING ERRCODE = 'check_violation';
  END IF;
  -- Only people give a payment up, and never one that was or may be paid.
  IF NEW.status = 'reserve_released' AND OLD.status <> NEW.status AND (EXISTS (
    SELECT FROM transfer_attempts a WHERE a.transfer_id = NEW.id
       AND (a.status <> 'failed' OR a.rail_id IS NOT NULL)
  ) OR NOT EXISTS (
    SELECT FROM transfer_resolutions r WHERE r.transfer_id = NEW.id
       AND r.decision = 'approved' AND r.outcome = 'not_paid'
  )) THEN
    RAISE EXCEPTION 'this money may have been paid' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION check_batch_step() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'a batch starts as a draft' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status <> OLD.status THEN
    IF (OLD.status, NEW.status) NOT IN (
      ('draft', 'risk_screened'), ('risk_screened', 'approved'), ('approved', 'funded'),
      ('funded', 'dispatching'), ('dispatching', 'completed'),
      ('dispatching', 'partially_failed'),
      ('draft', 'cancelled'), ('risk_screened', 'cancelled'), ('approved', 'cancelled')
    ) THEN
      RAISE EXCEPTION 'a batch cannot go from % to %', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'approved' AND
       (SELECT count(*) FROM batch_approvals WHERE batch_id = NEW.id) < NEW.approvals_needed
    THEN
      RAISE EXCEPTION 'not enough approvals' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'cancelled' AND OLD.funding_asked_at IS NOT NULL THEN
      RAISE EXCEPTION 'the ledger may have reserved its money' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status IN ('completed', 'partially_failed') AND EXISTS (
      SELECT FROM transfers t WHERE t.batch_id = NEW.id
         AND t.status NOT IN ('booked', 'reserve_released', 'held', 'cancelled')
    ) THEN
      RAISE EXCEPTION 'some of its payments are still open' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- What people approve stays what they saw.
  IF OLD.status <> 'draft' AND
     (NEW.cycle_id, NEW.programme_id, NEW.amount, NEW.currency, NEW.created_by, NEW.fx_rate_id,
      NEW.payable, NEW.held, NEW.total, NEW.fund_total, NEW.approvals_needed)
     IS DISTINCT FROM
     (OLD.cycle_id, OLD.programme_id, OLD.amount, OLD.currency, OLD.created_by, OLD.fx_rate_id,
      OLD.payable, OLD.held, OLD.total, OLD.fund_total, OLD.approvals_needed)
  THEN
    RAISE EXCEPTION 'a screened batch does not change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- Down Migration

-- What is booked stays in the ledger: booking it again finds it there.
DROP TRIGGER check_transfer_step ON transfers;
UPDATE transfers SET status = CASE status WHEN 'booked' THEN 'confirmed' ELSE 'failed' END
 WHERE status IN ('booked', 'reserve_released');
DROP INDEX transfers_to_book, transfers_open;
ALTER TABLE transfers DROP COLUMN booking_problem, DROP COLUMN book_after;
ALTER TABLE transfers DROP CONSTRAINT transfers_status_check;
ALTER TABLE transfers ADD CONSTRAINT transfers_status_check CHECK (status IN (
  'pending', 'held', 'cancelled', 'funds_reserved', 'risk_cleared', 'submitted',
  'accepted_by_rail', 'unknown', 'confirmed', 'failed', 'manual_review'));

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
CREATE TRIGGER check_transfer_step BEFORE UPDATE ON transfers
  FOR EACH ROW EXECUTE FUNCTION check_transfer_step();

CREATE OR REPLACE FUNCTION check_batch_step() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'a batch starts as a draft' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status <> OLD.status THEN
    IF (OLD.status, NEW.status) NOT IN (
      ('draft', 'risk_screened'), ('risk_screened', 'approved'), ('approved', 'funded'),
      ('funded', 'dispatching'), ('dispatching', 'completed'),
      ('dispatching', 'partially_failed'),
      ('draft', 'cancelled'), ('risk_screened', 'cancelled'), ('approved', 'cancelled')
    ) THEN
      RAISE EXCEPTION 'a batch cannot go from % to %', OLD.status, NEW.status
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'approved' AND
       (SELECT count(*) FROM batch_approvals WHERE batch_id = NEW.id) < NEW.approvals_needed
    THEN
      RAISE EXCEPTION 'not enough approvals' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'cancelled' AND OLD.funding_asked_at IS NOT NULL THEN
      RAISE EXCEPTION 'the ledger may have reserved its money' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  -- What people approve stays what they saw.
  IF OLD.status <> 'draft' AND
     (NEW.cycle_id, NEW.programme_id, NEW.amount, NEW.currency, NEW.created_by, NEW.fx_rate_id,
      NEW.payable, NEW.held, NEW.total, NEW.fund_total, NEW.approvals_needed)
     IS DISTINCT FROM
     (OLD.cycle_id, OLD.programme_id, OLD.amount, OLD.currency, OLD.created_by, OLD.fx_rate_id,
      OLD.payable, OLD.held, OLD.total, OLD.fund_total, OLD.approvals_needed)
  THEN
    RAISE EXCEPTION 'a screened batch does not change' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
