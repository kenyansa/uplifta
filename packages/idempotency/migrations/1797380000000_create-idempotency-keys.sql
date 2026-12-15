-- Up Migration
-- Requests by the key their sender chose (spec §5.2). Nothing here can be
-- read without that key: it is stored as a hash, the request as an HMAC made
-- with it, and the response encrypted with it.
CREATE TABLE idempotency_keys (
  -- Keys belong to whoever sent them, so nobody can meet another's.
  principal    text NOT NULL,
  key_hash     bytea NOT NULL,
  request_hash bytea NOT NULL,
  -- The execution that may write the response. A later one replaces it.
  attempt      uuid NOT NULL,
  -- While it runs. Once past, the execution is taken for dead.
  locked_until timestamptz NOT NULL,
  -- Null until the outcome is known.
  response     bytea,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (principal, key_hash)
);

CREATE INDEX idempotency_keys_created_at ON idempotency_keys (created_at);

-- Down Migration
DROP TABLE idempotency_keys;
