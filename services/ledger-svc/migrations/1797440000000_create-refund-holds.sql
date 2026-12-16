-- Up Migration
-- Refunds of gifts that may already be with a programme (ADR-0007). Before
-- the gateway is asked to give money back, it is set aside here, so that no
-- payout can use it in the meantime.

CREATE TABLE refund_holds (
  -- donation-svc's id of the refund.
  id              uuid PRIMARY KEY,
  donation_id     uuid NOT NULL REFERENCES gifts (donation_id),
  -- Both in the gift's currency: from the gift itself, and from the reserve
  -- for what has been paid out to beneficiaries and cannot be called back.
  from_gift       bigint NOT NULL CHECK (from_gift >= 0),
  from_reserve    bigint NOT NULL CHECK (from_reserve >= 0),
  coverage_source text CHECK (coverage_source IN ('general_reserve')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (from_gift + from_reserve > 0),
  -- Nothing is covered unless somebody named what covers it.
  CHECK (from_reserve = 0 OR coverage_source IS NOT NULL)
);
CREATE INDEX refund_holds_donation ON refund_holds (donation_id);

-- A gift's part of an allocation that was taken back. The allocation itself
-- is never changed: having a row here is what makes the part REVERSED.
CREATE TABLE allocation_reversals (
  allocation_id uuid NOT NULL REFERENCES allocations (id),
  donation_id   uuid NOT NULL REFERENCES gifts (donation_id),
  refund_id     uuid NOT NULL,
  entry_id      uuid NOT NULL UNIQUE REFERENCES journal_entries (id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (allocation_id, donation_id)
);
CREATE INDEX allocations_programme ON allocations (programme_id, created_at, id);
CREATE INDEX gift_movements_allocation ON gift_movements (allocation_id)
  WHERE allocation_id IS NOT NULL;

-- A part that is taken back is a movement the other way.
ALTER TABLE gift_movements DROP CONSTRAINT gift_movements_check1;

CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON refund_holds
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON allocation_reversals
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();

GRANT SELECT ON refund_holds, allocation_reversals TO ledger_svc;
GRANT INSERT (id, donation_id, from_gift, from_reserve, coverage_source)
  ON refund_holds TO ledger_svc;
GRANT INSERT (allocation_id, donation_id, refund_id, entry_id)
  ON allocation_reversals TO ledger_svc;

-- Down Migration
DROP TABLE allocation_reversals, refund_holds;
DROP INDEX allocations_programme, gift_movements_allocation;
ALTER TABLE gift_movements ADD CONSTRAINT gift_movements_check1
  CHECK (allocation_id IS NULL OR change < 0);
