-- Up Migration
-- Signals about people, their payout numbers and the officers who enroll them
-- (spec §9.4), as registry-svc tells them. Ids only, no personal data.

CREATE TABLE enrollments (
  beneficiary_id uuid PRIMARY KEY,
  programme_id   uuid NOT NULL,
  country        text NOT NULL,
  officer_id     text NOT NULL,
  enrolled_at    timestamptz NOT NULL,
  outside_area   boolean NOT NULL,
  -- Others whom the same officer enrolled at exactly this point.
  same_point     uuid[] NOT NULL
);
CREATE INDEX enrollments_officer ON enrollments (programme_id, officer_id, enrolled_at);

CREATE TABLE payout_numbers (
  instrument_id  uuid PRIMARY KEY,
  beneficiary_id uuid NOT NULL,
  programme_id   uuid NOT NULL,
  agent_id       text NOT NULL,
  name_score     integer CHECK (name_score BETWEEN 0 AND 100),
  sim_swapped_at timestamptz,
  -- Others who are or were paid on the same number.
  shared_with    uuid[] NOT NULL,
  registered_at  timestamptz NOT NULL
);
CREATE INDEX payout_numbers_beneficiary ON payout_numbers (beneficiary_id, registered_at);

-- What was paid, for the fraud-loss rate.
CREATE TABLE payments (
  transfer_id    uuid PRIMARY KEY,
  beneficiary_id uuid NOT NULL,
  programme_id   uuid NOT NULL,
  country        text NOT NULL,
  amount         bigint NOT NULL CHECK (amount > 0),
  currency       text NOT NULL,
  paid_at        timestamptz NOT NULL
);
CREATE INDEX payments_beneficiary ON payments (beneficiary_id);
CREATE INDEX payments_programme ON payments (programme_id, currency);

-- From which score a case is opened, and from which a person is not paid.
-- A programme without a row has the usual ones.
CREATE TABLE risk_thresholds (
  programme_id uuid PRIMARY KEY,
  case_from    integer NOT NULL CHECK (case_from BETWEEN 1 AND 100),
  hold_from    integer NOT NULL CHECK (hold_from BETWEEN 1 AND 100),
  version      integer NOT NULL,
  changed_by   text NOT NULL,
  changed_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE fraud_cases (
  id           uuid PRIMARY KEY,
  programme_id uuid NOT NULL,
  country      text NOT NULL,
  subject_type text NOT NULL CHECK (subject_type IN ('officer', 'beneficiary')),
  subject_id   text NOT NULL,
  status       text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'investigating', 'confirmed', 'closed')),
  -- Whether it was fraud; null until somebody has found out.
  fraud        boolean,
  version      integer NOT NULL DEFAULT 1,
  opened_at    timestamptz NOT NULL DEFAULT now(),
  -- Who looks into it.
  analyst      text,
  closed_at    timestamptz,
  CHECK ((status IN ('open', 'investigating')) = (fraud IS NULL)),
  CHECK (status <> 'confirmed' OR fraud),
  CHECK ((status = 'closed') = (closed_at IS NOT NULL)),
  CHECK (status = 'open' OR analyst IS NOT NULL)
);
-- What comes up while somebody is being looked into belongs to that case.
CREATE UNIQUE INDEX fraud_cases_live ON fraud_cases (programme_id, subject_type, subject_id)
  WHERE status <> 'closed';

CREATE TABLE fraud_case_signals (
  case_id  uuid NOT NULL REFERENCES fraud_cases (id),
  signal   text NOT NULL,
  score    integer NOT NULL CHECK (score BETWEEN 1 AND 100),
  -- How many people it is about.
  people   integer NOT NULL CHECK (people >= 0),
  found_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (case_id, signal)
);

-- The people whom the signals point to. `fraud` once somebody has found so.
CREATE TABLE fraud_case_people (
  case_id        uuid NOT NULL REFERENCES fraud_cases (id),
  beneficiary_id uuid NOT NULL,
  fraud          boolean NOT NULL DEFAULT false,
  PRIMARY KEY (case_id, beneficiary_id)
);
CREATE INDEX fraud_case_people_beneficiary ON fraud_case_people (beneficiary_id);

-- Down Migration
DROP TABLE fraud_case_people, fraud_case_signals, fraud_cases, risk_thresholds, payments,
  payout_numbers, enrollments;
