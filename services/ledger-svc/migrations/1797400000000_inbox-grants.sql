-- Up Migration
-- The consumer's record of handled donation events (packages/inbox).
GRANT SELECT, INSERT ON inbox TO ledger_svc;

-- Down Migration
REVOKE ALL ON inbox FROM ledger_svc;
