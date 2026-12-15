-- Up Migration
-- The audit trail (spec §5.6): who did what, when and why, as a hash chain.
-- Each row's hash covers every other column and the hash before it, so a
-- change to any row shows up in the chain (src/chain.ts). This migration runs
-- as audit_svc_owner; the service connects as audit_svc, which can only add.
CREATE TABLE audit_events (
  -- 1, 2, 3 with no gaps: a missing row is visible.
  seq               bigint PRIMARY KEY CHECK (seq > 0),
  -- The event this row came from. Delivered twice, it is still one row.
  event_id          uuid NOT NULL UNIQUE,
  occurred_at       timestamptz NOT NULL,
  recorded_at       timestamptz NOT NULL,
  producer          text NOT NULL,
  trace_id          text NOT NULL,
  aggregate_id      text NOT NULL,
  aggregate_version bigint NOT NULL,
  actor_type        text NOT NULL,
  actor_id          text NOT NULL,
  action            text NOT NULL,
  target_type       text NOT NULL,
  target_id         text NOT NULL,
  before_hash       text CHECK (before_hash ~ '^[0-9a-f]{64}$'),
  after_hash        text CHECK (after_hash ~ '^[0-9a-f]{64}$'),
  reason            text,
  -- Unique, so the chain can never fork. 64 zeros for the first row.
  prev_hash         text NOT NULL UNIQUE CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  hash              text NOT NULL UNIQUE CHECK (hash ~ '^[0-9a-f]{64}$'),
  CHECK ((seq = 1) = (prev_hash = repeat('0', 64)))
);
-- For the history of one record, and of one person.
CREATE INDEX audit_events_target ON audit_events (target_type, target_id, seq);
CREATE INDEX audit_events_actor ON audit_events (actor_id, seq);

-- The service has no privilege to change rows; the trigger also stops the
-- owner, a later migration included.
CREATE FUNCTION reject_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % refused', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();

GRANT SELECT, INSERT ON audit_events TO audit_svc;
-- The consumer's record of handled messages (packages/inbox).
GRANT SELECT, INSERT ON inbox TO audit_svc;

-- Down Migration
REVOKE ALL ON inbox FROM audit_svc;
DROP TABLE audit_events;
DROP FUNCTION reject_change;
