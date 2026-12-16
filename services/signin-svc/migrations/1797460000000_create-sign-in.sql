-- Up Migration
-- Donors who sign in by an emailed link (ADR-0008). Nothing here opens an
-- account: secrets are stored as hashes, and addresses are encrypted.

CREATE TABLE accounts (
  -- Who they are to every other service.
  id           uuid PRIMARY KEY,
  -- A keyed hash, to find the account by address.
  email_index  text NOT NULL UNIQUE,
  email_sealed text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE links (
  id           uuid PRIMARY KEY,
  secret_hash  text NOT NULL UNIQUE,
  email_index  text NOT NULL,
  email_sealed text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  used_at      timestamptz
);
CREATE INDEX links_by_address ON links (email_index, created_at);

CREATE TABLE sessions (
  id         uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  ended_at   timestamptz,
  end_reason text CHECK (end_reason IN ('signed_out', 'copied')),
  CHECK ((ended_at IS NULL) = (end_reason IS NULL))
);

-- Every secret a session has had. Replaced ones are kept: if any of them
-- turns up again, it was copied.
CREATE TABLE session_secrets (
  secret_hash text PRIMARY KEY,
  session_id  uuid NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
  replaced_at timestamptz
);
CREATE UNIQUE INDEX session_secrets_one_current ON session_secrets (session_id)
  WHERE replaced_at IS NULL;

-- Down Migration
DROP TABLE session_secrets, sessions, links, accounts;
