-- Up Migration

-- The check of a payment's steps looks at nothing but a change of status. It
-- ran for every row of every update all the same: pricing a batch of 100,000,
-- which sets only what each payment takes from the fund, took longer than a
-- statement may, and was tried again for ever. A step always names status in
-- its SET, so this misses none.
DROP TRIGGER check_transfer_step ON transfers;
CREATE TRIGGER check_transfer_step BEFORE UPDATE OF status ON transfers
  FOR EACH ROW EXECUTE FUNCTION check_transfer_step();

-- Down Migration

DROP TRIGGER check_transfer_step ON transfers;
CREATE TRIGGER check_transfer_step BEFORE UPDATE ON transfers
  FOR EACH ROW EXECUTE FUNCTION check_transfer_step();
