-- Up Migration

-- Numbers that were given another SIM card, as a carrier would tell (§9.4). Made up.
CREATE TABLE sim_swaps (
  number_hash text PRIMARY KEY CHECK (number_hash ~ '^[0-9a-f]{64}$'),
  swapped_at timestamptz NOT NULL
);

-- Down Migration

DROP TABLE sim_swaps;
