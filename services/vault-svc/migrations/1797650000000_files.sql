-- Up Migration

-- Photos, consent evidence, and records that wait for a person (ADR-0010).
-- Each file has a data key of its own, wrapped by Vault, as values have.
CREATE TABLE files (
  token text PRIMARY KEY CHECK (token ~ '^tok_file_[0-9a-f]{32}$'),
  kind text NOT NULL CHECK (kind IN ('photo', 'consent_evidence', 'record')),
  content_type text NOT NULL CHECK (content_type ~ '^[a-z]+/[a-z0-9.+-]+$'),
  country text NOT NULL CHECK (country IN ('KE', 'UG', 'TZ', 'MW', 'BW')),
  caller text NOT NULL,
  -- The caller's own id for it: asked again, it gets the same token.
  request_id uuid NOT NULL,
  size integer NOT NULL CHECK (size > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  parts smallint NOT NULL CHECK (parts > 0),
  wrapped_key text NOT NULL CHECK (wrapped_key ~ '^vault:v[0-9]+:'),
  key_version integer NOT NULL
    GENERATED ALWAYS AS (substring(wrapped_key FROM '^vault:v([0-9]+):')::integer) STORED,
  -- A photo's difference hash (src/photos.ts), once it is complete. It never leaves here.
  photo_hash bigint CHECK (photo_hash IS NULL OR kind = 'photo'),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (caller, request_id),
  CHECK (kind <> 'photo' OR completed_at IS NULL OR photo_hash IS NOT NULL)
);
CREATE INDEX files_key_version ON files (key_version);
CREATE INDEX files_photos ON files (country) WHERE photo_hash IS NOT NULL;

-- A file in parts of at most 256 KB, each sealed on its own and bound to its place.
CREATE TABLE file_parts (
  token text NOT NULL REFERENCES files ON DELETE CASCADE,
  n smallint NOT NULL CHECK (n >= 0),
  sealed bytea NOT NULL CHECK (length(sealed) > 28),
  PRIMARY KEY (token, n)
);

-- Down Migration

DROP TABLE file_parts;
DROP TABLE files;
