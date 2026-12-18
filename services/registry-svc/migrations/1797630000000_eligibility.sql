-- Up Migration

-- A programme's rules, one row for each version. What was decided with one
-- has to stay explainable, so none is ever changed (KYB-6).
CREATE TABLE eligibility_rule_sets (
  programme_id uuid NOT NULL REFERENCES programmes (id),
  version integer NOT NULL CHECK (version >= 1),
  rules jsonb NOT NULL CHECK (jsonb_typeof(rules) = 'array' AND jsonb_array_length(rules) > 0),
  reason text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (programme_id, version)
);

-- What came of them for somebody: each rule, and what was found.
CREATE TABLE eligibility_decisions (
  id uuid PRIMARY KEY,
  beneficiary_id uuid NOT NULL REFERENCES beneficiaries (id),
  programme_id uuid NOT NULL,
  rule_set_version integer NOT NULL,
  eligible boolean NOT NULL,
  results jsonb NOT NULL CHECK (jsonb_typeof(results) = 'array'),
  decided_by text NOT NULL,
  decided_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (programme_id, rule_set_version) REFERENCES eligibility_rule_sets
);
CREATE INDEX eligibility_decisions_beneficiary ON eligibility_decisions (beneficiary_id, id);

CREATE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % refused', TG_TABLE_NAME, TG_OP;
END $$;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON eligibility_rule_sets
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON eligibility_decisions
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

-- Programmes that are here already start with their template's rules, as new ones do.
INSERT INTO eligibility_rule_sets (programme_id, version, rules, reason, created_by)
  SELECT id, 1,
         CASE template WHEN 'emergency' THEN '[]'::jsonb ELSE
           '[{"id": "in_census", "description": "Counted in the census", "fact": "in_census", "is": true},
             {"id": "counted_in_time", "description": "Counted before the programme was announced", "fact": "counted_before_announcement", "is": true}]'::jsonb
         END ||
         '[{"id": "in_target_area", "description": "Lives in the target area", "fact": "in_target_area", "is": true}]'::jsonb,
         'From the template', 'system'
    FROM programmes;

-- Down Migration

DROP TABLE eligibility_decisions;
DROP TABLE eligibility_rule_sets;
DROP FUNCTION refuse_change();
