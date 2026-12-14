-- Up Migration
-- The inbox (ADR-0004). A consumer records each message it handles in the
-- same transaction as the handler's work, keyed by (consumer, message_id):
-- a message delivered again hits the key and is skipped.
CREATE TABLE inbox (
  consumer          text NOT NULL,
  message_id        uuid NOT NULL,
  event_type        text NOT NULL,
  aggregate_id      text NOT NULL,
  aggregate_version bigint NOT NULL,
  -- processed: the handler ran. stale: skipped as older than one already applied.
  status            text NOT NULL CHECK (status IN ('processed', 'stale')),
  topic             text NOT NULL,
  kafka_partition   integer NOT NULL,
  kafka_offset      bigint NOT NULL,
  processed_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, message_id)
);

CREATE INDEX inbox_processed_at ON inbox (processed_at);

-- For consumers with ordering 'latest-wins': the last version applied per
-- aggregate, so an older event arriving late is not applied over a newer one.
CREATE TABLE inbox_aggregate_versions (
  consumer     text NOT NULL,
  topic        text NOT NULL,
  aggregate_id text NOT NULL,
  version      bigint NOT NULL,
  PRIMARY KEY (consumer, topic, aggregate_id)
);

-- Down Migration
DROP TABLE inbox_aggregate_versions;
DROP TABLE inbox;
