-- Up Migration

-- When to try again is kept here, not in RabbitMQ (ADR-0017): `due_at` for a
-- payment, `ask_at` for a question to the rail. So is how often it was put
-- off, which makes the next wait longer.
ALTER TABLE transfer_attempts
  ADD COLUMN tries integer NOT NULL DEFAULT 0,
  ADD COLUMN ask_tries integer NOT NULL DEFAULT 0;
-- These waited in RabbitMQ's delayed exchange, which is not used any more.
UPDATE transfer_attempts SET published_at = NULL
 WHERE status = 'queued' AND due_at > now();

-- Down Migration

ALTER TABLE transfer_attempts DROP COLUMN tries, DROP COLUMN ask_tries;
