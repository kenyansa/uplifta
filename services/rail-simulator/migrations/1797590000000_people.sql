-- Up Migration

-- A stand-in for each country's register of people. All of them are made up.
CREATE TABLE people (
  country text NOT NULL CHECK (country IN ('KE', 'UG', 'TZ', 'MW', 'BW')),
  national_id text NOT NULL,
  full_name text NOT NULL,
  date_of_birth date NOT NULL,
  PRIMARY KEY (country, national_id)
);

-- Whose phone or account a number is, where it is one of theirs. Others have
-- a name made up from the number.
CREATE TABLE account_names (
  number_hash text PRIMARY KEY CHECK (number_hash ~ '^[0-9a-f]{64}$'),
  name text NOT NULL
);

-- Down Migration

DROP TABLE account_names;
DROP TABLE people;
