-- Up Migration

-- What a caller asked to have tokenised, so that asking again after a lost
-- answer gives the same tokens. The fingerprint is a keyed hash made by Vault.
CREATE TABLE requests (
  caller text NOT NULL,
  request_id uuid NOT NULL,
  fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (caller, request_id)
);

-- One value each. Nothing here can be read without Vault's key.
CREATE TABLE tokens (
  token text PRIMARY KEY CHECK (token ~ '^tok_[a-z_]+_[0-9a-f]{32}$'),
  kind text NOT NULL
    CHECK (kind IN ('phone', 'account', 'national_id', 'full_name', 'date_of_birth', 'gps')),
  country text NOT NULL CHECK (country IN ('KE', 'UG', 'TZ', 'MW', 'BW')),
  caller text NOT NULL,
  request_id uuid NOT NULL,
  position smallint NOT NULL,
  -- AES-256-GCM with this row's own data key: nonce, tag, ciphertext.
  sealed bytea NOT NULL CHECK (length(sealed) > 28),
  -- That data key, encrypted by Vault. The number is the version of Vault's key.
  wrapped_key text NOT NULL CHECK (wrapped_key ~ '^vault:v[0-9]+:'),
  key_version integer NOT NULL
    GENERATED ALWAYS AS (substring(wrapped_key FROM '^vault:v([0-9]+):')::integer) STORED,
  -- Blind index: finds equal values without decrypting. Not for values so few
  -- or so personal that equality alone would say something, such as birth dates.
  lookup_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (caller, request_id, position),
  FOREIGN KEY (caller, request_id) REFERENCES requests,
  CHECK ((lookup_hash IS NOT NULL) = (kind IN ('phone', 'account', 'national_id')))
);
CREATE INDEX tokens_lookup ON tokens (lookup_hash) WHERE lookup_hash IS NOT NULL;
CREATE INDEX tokens_key_version ON tokens (key_version);

-- Down Migration

DROP TABLE tokens;
DROP TABLE requests;
