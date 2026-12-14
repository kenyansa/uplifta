-- Up Migration
-- The transactional outbox (ADR-0004). A service writes its state change and
-- the events describing it in one transaction; the relay publishes them.
-- Column names stay close to Debezium's outbox event router, so the relay
-- could be swapped for change data capture without touching producers.
CREATE TABLE outbox (
  seq          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id     uuid NOT NULL UNIQUE,
  topic        text NOT NULL,
  -- The aggregate id: the Kafka key, so one aggregate's events share a
  -- partition and keep their order.
  message_key  text NOT NULL,
  event_type   text NOT NULL,
  -- The whole event in its wire form (envelope and payload).
  payload      jsonb NOT NULL,
  -- Trace context (traceparent) of the transaction that wrote the event.
  headers      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  attempts     integer NOT NULL DEFAULT 0,
  last_error   text
);

-- The relay's work queue: only unsent rows, in write order.
CREATE INDEX outbox_unpublished ON outbox (seq) WHERE published_at IS NULL;
-- For pruning sent rows.
CREATE INDEX outbox_published_at ON outbox (published_at) WHERE published_at IS NOT NULL;

-- Down Migration
DROP TABLE outbox;
