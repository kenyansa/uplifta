-- Up Migration

CREATE TABLE payout_batches (
  id uuid PRIMARY KEY,
  cycle_id uuid NOT NULL,
  programme_id uuid NOT NULL,
  country text NOT NULL,
  -- What each beneficiary gets, in minor units.
  amount bigint NOT NULL CHECK (amount > 0),
  currency text NOT NULL,
  pay_on date NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN (
    'draft', 'risk_screened', 'approved', 'funded', 'dispatching', 'completed',
    'partially_failed', 'cancelled')),
  version integer NOT NULL DEFAULT 1,
  -- The maker. Never one of the approvers (§5.4).
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  -- The rate it is priced at, from `currency` to the fund's: locked when it is made.
  fx_rate_id text NOT NULL,
  fx_numerator bigint NOT NULL CHECK (fx_numerator > 0),
  fx_denominator bigint NOT NULL CHECK (fx_denominator > 0),

  -- How far its payees have been read from the registry.
  collect_after uuid,
  collected_at timestamptz,
  -- In another batch of this cycle already.
  skipped integer NOT NULL DEFAULT 0,

  -- Known once it is screened, and fixed from then on.
  payable integer CHECK (payable >= 0),
  held integer CHECK (held >= 0),
  total bigint CHECK (total > 0),
  fund_total bigint CHECK (fund_total > 0),
  approvals_needed integer CHECK (approvals_needed IN (1, 2)),

  -- Set before the ledger is asked, so we never forget that it may have said yes.
  funding_asked_at timestamptz,
  funding_problem text,
  cancelled_by text,
  cancel_reason text,
  UNIQUE (id, created_by),
  UNIQUE (id, cycle_id),
  CHECK (status IN ('draft', 'cancelled') OR
    (payable > 0 AND num_nulls(held, total, fund_total, approvals_needed) = 0)),
  CHECK ((status = 'cancelled') = (cancel_reason IS NOT NULL)),
  CHECK ((status = 'cancelled') = (cancelled_by IS NOT NULL))
);
CREATE INDEX payout_batches_programme ON payout_batches (programme_id, created_at);
CREATE INDEX payout_batches_waiting ON payout_batches (created_at)
  WHERE status IN ('draft', 'approved');

CREATE TABLE batch_approvals (
  batch_id uuid NOT NULL,
  approver_id text NOT NULL,
  maker_id text NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now(),
  -- Once each, so approving twice never counts as two people.
  PRIMARY KEY (batch_id, approver_id),
  FOREIGN KEY (batch_id, maker_id) REFERENCES payout_batches (id, created_by),
  CONSTRAINT not_the_maker CHECK (approver_id <> maker_id)
);

-- One payment to one beneficiary.
CREATE TABLE transfers (
  id uuid PRIMARY KEY,
  batch_id uuid NOT NULL,
  cycle_id uuid NOT NULL,
  beneficiary_id uuid NOT NULL,
  instrument_id uuid NOT NULL,
  rail text NOT NULL,
  -- A vault token, never the number.
  number_token text NOT NULL CHECK (number_token ~ '^tok_(phone|account)_[0-9a-f]{32}$'),
  bank_code text,
  language text NOT NULL,
  number_changed_at timestamptz,
  -- Its share of the batch's fund_total.
  fund_amount bigint CHECK (fund_amount > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'held', 'cancelled')),
  screened_at timestamptz,
  -- The risk rules that held it back.
  held_for text[],
  FOREIGN KEY (batch_id, cycle_id) REFERENCES payout_batches (id, cycle_id),
  CHECK (status <> 'held' OR cardinality(held_for) > 0)
);
-- Nobody is paid twice for one cycle (§5.2), in whatever batch they are.
CREATE UNIQUE INDEX transfers_once_per_cycle ON transfers (beneficiary_id, cycle_id)
  WHERE status NOT IN ('held', 'cancelled');
CREATE INDEX transfers_batch ON transfers (batch_id, id);
CREATE INDEX transfers_unscreened ON transfers (batch_id, id) WHERE screened_at IS NULL;

-- The last line of defence: whatever the code does, a batch takes no short cut,
-- and is not approved without enough people who said yes.
CREATE FUNCTION check_batch_step() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE TRIGGER check_batch_step BEFORE INSERT OR UPDATE ON payout_batches
  FOR EACH ROW EXECUTE FUNCTION check_batch_step();

-- Down Migration

DROP TABLE transfers, batch_approvals, payout_batches;
DROP FUNCTION check_batch_step;
