-- Up Migration

CREATE TABLE programmes (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 3 AND 100),
  country text NOT NULL,
  -- What its beneficiaries are paid in: the country's own money.
  currency text NOT NULL,
  -- Its accounts in the ledger. Until then no gift can reach it.
  accounts_opened_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((country, currency) IN
    (('KE', 'KES'), ('UG', 'UGX'), ('TZ', 'TZS'), ('MW', 'MWK'), ('BW', 'BWP'))),
  UNIQUE (id, country),
  UNIQUE (id, currency)
);
CREATE UNIQUE INDEX programmes_name ON programmes (lower(name));

-- One round of payments: everyone approved gets the same amount.
CREATE TABLE programme_cycles (
  id uuid PRIMARY KEY,
  programme_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 3 AND 100),
  -- Minor units, as everywhere.
  amount bigint NOT NULL CHECK (amount > 0),
  currency text NOT NULL,
  pay_on date NOT NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (programme_id, currency) REFERENCES programmes (id, currency)
);
CREATE UNIQUE INDEX programme_cycles_name ON programme_cycles (programme_id, lower(name));

-- Personal data is in vault-svc. The checks let nothing but its tokens in here.
CREATE TABLE beneficiaries (
  id uuid PRIMARY KEY,
  programme_id uuid NOT NULL,
  country text NOT NULL,
  status text NOT NULL CHECK (status IN (
    'censused', 'enrolled', 'verified', 'eligible', 'approved', 'active', 'graduated',
    'rejected', 'on_hold', 'flagged', 'withdrawn')),
  -- For messages to them (ISO 639-1).
  language text NOT NULL CHECK (language ~ '^[a-z]{2}$'),
  full_name_token text NOT NULL UNIQUE CHECK (full_name_token ~ '^tok_full_name_[0-9a-f]{32}$'),
  national_id_token text NOT NULL UNIQUE
    CHECK (national_id_token ~ '^tok_national_id_[0-9a-f]{32}$'),
  date_of_birth_token text NOT NULL UNIQUE
    CHECK (date_of_birth_token ~ '^tok_date_of_birth_[0-9a-f]{32}$'),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (programme_id, country) REFERENCES programmes (id, country),
  UNIQUE (id, country)
);
CREATE INDEX beneficiaries_programme ON beneficiaries (programme_id, status, id);

-- Where a beneficiary's money goes.
CREATE TABLE payout_instruments (
  id uuid PRIMARY KEY,
  beneficiary_id uuid NOT NULL,
  country text NOT NULL,
  rail text NOT NULL,
  number_token text NOT NULL UNIQUE,
  bank_code text CHECK (bank_code ~ '^[A-Z0-9]{2,11}$'),
  -- The independent agent who registered it: never our own staff (§9.2 KYB-3).
  agent_id text NOT NULL CHECK (length(agent_id) BETWEEN 3 AND 50),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (beneficiary_id, country) REFERENCES beneficiaries (id, country),
  -- Rails are named after their country: mpesa-ke.
  CHECK (right(rail, 3) = '-' || lower(country)),
  CHECK (CASE WHEN rail LIKE 'bank-%'
    THEN number_token ~ '^tok_account_[0-9a-f]{32}$' AND bank_code IS NOT NULL
    ELSE number_token ~ '^tok_phone_[0-9a-f]{32}$' AND bank_code IS NULL END)
);
-- One to pay to at a time (EGR-4).
CREATE UNIQUE INDEX payout_instruments_active ON payout_instruments (beneficiary_id) WHERE active;

-- Down Migration

DROP TABLE payout_instruments;
DROP TABLE beneficiaries;
DROP TABLE programme_cycles;
DROP TABLE programmes;
