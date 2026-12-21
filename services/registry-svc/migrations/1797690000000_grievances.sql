-- Up Migration
-- Grievances from beneficiaries and anyone else, by USSD or SMS (§9.2 KYB-7,
-- ADR-0013). No phone number: the caller's is used once, to find whose it is.
-- What they said is kept by the vault; here only its token.
CREATE TABLE grievances (
  id uuid PRIMARY KEY,
  -- What the caller is told, to quote: G and six letters or digits.
  number text NOT NULL UNIQUE CHECK (number ~ '^G[2-9A-HJ-NP-Z]{6}$'),
  channel text NOT NULL CHECK (channel IN ('ussd', 'sms')),
  -- The provider's id of the session or message: filed once, however often it asks.
  source_id text NOT NULL CHECK (length(source_id) BETWEEN 1 AND 100),
  country text NOT NULL CHECK (country IN ('KE', 'UG', 'TZ', 'MW', 'BW')),
  kind text NOT NULL CHECK (kind IN
    ('not_received', 'wrong_person', 'money_taken', 'staff_misconduct', 'other')),
  -- Whose number called; null when it is nobody's we know, or more than one's.
  beneficiary_id uuid REFERENCES beneficiaries (id),
  words_token text,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'taken', 'resolved')),
  -- Whether it holds the beneficiary's payouts now (D42).
  holding boolean NOT NULL DEFAULT false,
  owner text,
  resolution text CHECK (length(resolution) BETWEEN 5 AND 500),
  resolved_by text,
  resolved_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  filed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel, source_id),
  -- Words about staff are an allegation, which integrity officers alone may read (D41).
  CHECK (words_token IS NULL OR words_token ~ CASE kind
    WHEN 'staff_misconduct' THEN '^tok_allegation_[0-9a-f]{32}$'
    ELSE '^tok_grievance_[0-9a-f]{32}$' END),
  CHECK ((status = 'open') = (owner IS NULL)),
  CHECK ((status = 'resolved') =
    (resolution IS NOT NULL AND resolved_by IS NOT NULL AND resolved_at IS NOT NULL)),
  CHECK (NOT holding OR (beneficiary_id IS NOT NULL AND status <> 'resolved'))
);
CREATE INDEX grievances_queue ON grievances (filed_at) WHERE status <> 'resolved';
CREATE INDEX grievances_of ON grievances (beneficiary_id);

-- Down Migration
DROP TABLE grievances;
