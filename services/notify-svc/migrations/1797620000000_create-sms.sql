-- Up Migration
-- Messages to beneficiaries about money that arrived. No phone number and not
-- even its token: both are asked for when the message is sent.
CREATE TABLE sms (
  id             uuid PRIMARY KEY,
  -- One message for each payment, whatever arrives twice.
  transfer_id    uuid NOT NULL UNIQUE,
  beneficiary_id uuid NOT NULL,
  amount         bigint NOT NULL CHECK (amount > 0),
  currency       text NOT NULL,
  status         text NOT NULL DEFAULT 'due'
    CHECK (status IN ('due', 'sent', 'no_phone', 'refused', 'failed')),
  -- What the provider calls it, to find it there.
  provider_id    text,
  attempts       int NOT NULL DEFAULT 0,
  due_at         timestamptz NOT NULL DEFAULT now(),
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sms_due ON sms (due_at) WHERE status = 'due';

-- Down Migration
DROP TABLE sms;
