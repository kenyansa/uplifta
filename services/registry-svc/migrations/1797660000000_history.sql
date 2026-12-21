-- Up Migration

-- What happened to somebody, for the staff who look after them (PLAN 3.8).
-- The audit trail is the proof and is for auditors; this is the story, kept
-- with each change in the change's own transaction. Ids and words, no
-- personal data: a reason is what a member of staff wrote, as on the trail.
CREATE TABLE beneficiary_history (
  id uuid PRIMARY KEY,
  beneficiary_id uuid NOT NULL REFERENCES beneficiaries (id),
  version integer NOT NULL,
  action text NOT NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('user', 'service', 'system')),
  actor_id text NOT NULL,
  status text NOT NULL,
  previous_status text,
  review_reasons text[] NOT NULL,
  reason text,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX beneficiary_history_of ON beneficiary_history (beneficiary_id, at);

-- Down Migration

DROP TABLE beneficiary_history;
