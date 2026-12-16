-- Up Migration
-- Emails to send about gifts. No addresses: donation-svc gives one when it is
-- needed (ADR-0008).
CREATE TABLE emails (
  id          uuid PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('receipt', 'refund')),
  donation_id uuid NOT NULL,
  -- The payment or the refund it tells of: one email for each, whatever arrives twice.
  about       uuid NOT NULL,
  amount      bigint NOT NULL CHECK (amount > 0),
  currency    text NOT NULL,
  status      text NOT NULL DEFAULT 'due' CHECK (status IN ('due', 'sent', 'no_address', 'failed')),
  attempts    int NOT NULL DEFAULT 0,
  due_at      timestamptz NOT NULL DEFAULT now(),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, about)
);
CREATE INDEX emails_due ON emails (due_at) WHERE status = 'due';

-- Down Migration
DROP TABLE emails;
