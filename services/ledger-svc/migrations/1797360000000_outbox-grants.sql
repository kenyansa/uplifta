-- Up Migration
-- The service queues events, and its relay marks them sent and prunes old
-- ones. The outbox is bookkeeping, not part of the ledger, so its rows may
-- change (ADR-0004 §8). The table comes from packages/outbox.
GRANT SELECT, INSERT, UPDATE, DELETE ON outbox TO ledger_svc;

-- Down Migration
REVOKE ALL ON outbox FROM ledger_svc;
