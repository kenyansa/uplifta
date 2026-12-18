-- Up Migration

-- Finds people with a similar name and birth date anywhere in a country
-- (ADR-0009). Each row is a numbered keyed hash, so no two are equal, whoever
-- they are about; whose it is, is encrypted. No times and no references: they
-- would say which rows belong together.
CREATE TABLE person_index (
  hash bytea PRIMARY KEY CHECK (length(hash) = 32),
  sealed bytea NOT NULL
);

-- Whether a request's person is in there. Only requests with a name and a birth date can be.
ALTER TABLE requests ADD COLUMN indexed boolean NOT NULL DEFAULT false;

-- Down Migration

ALTER TABLE requests DROP COLUMN indexed;
DROP TABLE person_index;
