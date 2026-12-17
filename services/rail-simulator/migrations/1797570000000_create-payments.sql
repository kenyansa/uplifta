-- Up Migration

-- What a provider would know about the payments it was asked to make. How one
-- ends is decided when it is accepted, and shows once settles_at has passed.
-- Phone and account numbers are not kept.
CREATE TABLE payments (
  rail text NOT NULL,
  -- Ours: one payment for each, however often it is asked for.
  reference uuid NOT NULL,
  -- The provider's own id, as on its statement.
  receipt text NOT NULL UNIQUE,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL,
  account_name text NOT NULL,
  outcome text NOT NULL
    CHECK (outcome IN ('paid', 'insufficient_float', 'account_not_found')),
  accepted_at timestamptz NOT NULL DEFAULT now(),
  settles_at timestamptz NOT NULL,
  PRIMARY KEY (rail, reference)
);
-- For statements.
CREATE INDEX payments_settled ON payments (rail, settles_at) WHERE outcome = 'paid';

-- Callbacks to send, once each: providers do not try again (docs/sandboxes.md).
CREATE TABLE callbacks (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  rail text NOT NULL,
  -- May be one the provider has never heard of.
  reference uuid NOT NULL,
  -- result: how a payment ended. progress: "still working on it".
  -- status: the answer to a question about it.
  about text NOT NULL CHECK (about IN ('result', 'progress', 'status')),
  url text NOT NULL,
  due_at timestamptz NOT NULL,
  sent_at timestamptz
);
CREATE INDEX callbacks_due ON callbacks (due_at) WHERE sent_at IS NULL;

-- How a rail misbehaves, where somebody has changed it.
CREATE TABLE rail_settings (
  rail text PRIMARY KEY,
  settings jsonb NOT NULL,
  version integer NOT NULL
);

-- Down Migration

DROP TABLE rail_settings;
DROP TABLE callbacks;
DROP TABLE payments;
