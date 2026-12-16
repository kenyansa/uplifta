-- Up Migration
-- Refunds that first take the gift back from its programme, and those a
-- person must decide about (ADR-0007).

ALTER TABLE donations DROP CONSTRAINT donations_status_check;
ALTER TABLE donations ADD CONSTRAINT donations_status_check CHECK (status IN (
  'created', 'requires_action', 'processing', 'succeeded', 'failed', 'canceled',
  'refund_pending', 'refunded', 'disputed'));
ALTER TABLE donations DROP CONSTRAINT donations_check1;
ALTER TABLE donations ADD CONSTRAINT donations_paid_complete
  CHECK (status NOT IN ('succeeded', 'refund_pending', 'refunded', 'disputed')
         OR (receipt_number IS NOT NULL AND gateway_payment IS NOT NULL AND succeeded_at IS NOT NULL));

-- The ledger has set the money aside. Only then may the gateway be asked.
ALTER TABLE refunds ADD COLUMN held boolean NOT NULL DEFAULT false;
ALTER TABLE refunds ADD COLUMN failure_code text;
-- What pays back money that beneficiaries already have. Named by a person, with a reason.
ALTER TABLE refunds ADD COLUMN coverage_source text
  CHECK (coverage_source IN ('general_reserve'));
ALTER TABLE refunds ADD CHECK (coverage_source IS NULL OR (requested_by IS NOT NULL AND reason IS NOT NULL));

CREATE TABLE refund_requests (
  id              uuid PRIMARY KEY,
  donation_id     uuid NOT NULL REFERENCES donations (id),
  status          text NOT NULL DEFAULT 'pending_admin_review'
                    CHECK (status IN ('pending_admin_review', 'approved', 'declined')),
  -- Why it could not simply go back.
  cause           text NOT NULL CHECK (cause IN ('disbursed', 'window_passed', 'method')),
  -- The donor would rather have it help there than get it back.
  reallocate_to   jsonb,
  requested_by    text NOT NULL,
  decided_by      text,
  decision_reason text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  decided_at      timestamptz,
  CHECK ((status = 'pending_admin_review') = (decided_at IS NULL)),
  CHECK ((decided_by IS NULL) = (decided_at IS NULL))
);
CREATE UNIQUE INDEX refund_requests_one_open ON refund_requests (donation_id)
  WHERE status = 'pending_admin_review';

-- Down Migration
DROP TABLE refund_requests;
ALTER TABLE refunds DROP COLUMN coverage_source, DROP COLUMN failure_code, DROP COLUMN held;
ALTER TABLE donations DROP CONSTRAINT donations_paid_complete;
ALTER TABLE donations ADD CONSTRAINT donations_check1
  CHECK (status NOT IN ('succeeded', 'refunded', 'disputed')
         OR (receipt_number IS NOT NULL AND gateway_payment IS NOT NULL AND succeeded_at IS NOT NULL));
ALTER TABLE donations DROP CONSTRAINT donations_status_check;
ALTER TABLE donations ADD CONSTRAINT donations_status_check CHECK (status IN (
  'created', 'requires_action', 'processing', 'succeeded', 'failed', 'canceled',
  'refunded', 'disputed'));
