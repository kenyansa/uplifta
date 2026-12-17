-- Up Migration
-- Trace looks records up by id alone: whoever has an id seldom knows our name
-- for its type.
CREATE INDEX audit_events_target_id ON audit_events (target_id, seq);

-- Down Migration
DROP INDEX audit_events_target_id;
