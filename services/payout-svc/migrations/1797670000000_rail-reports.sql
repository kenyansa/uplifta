-- Up Migration
-- What rails told us they paid, in a callback or an answer, for statements
-- of sandboxes that give none (D39). Our reference, the rail's id, what it
-- says it paid and when: never a name, though a rail may send one.

CREATE TABLE rail_reports (
  rail        text NOT NULL,
  rail_id     text NOT NULL,
  reference   uuid NOT NULL,
  amount      bigint NOT NULL CHECK (amount > 0),
  currency    text NOT NULL,
  reported_at timestamptz NOT NULL DEFAULT now(),
  -- A rail tells of a payment many times; its statement has it once.
  PRIMARY KEY (rail, rail_id)
);
CREATE INDEX rail_reports_day ON rail_reports (rail, reported_at);

-- Down Migration
DROP TABLE rail_reports;
