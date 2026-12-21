-- Up Migration
-- The rail's side (§8.5): each day's statement, as the rail wrote it, and what
-- matching it against the other two sides found.

CREATE TABLE statements (
  id         uuid PRIMARY KEY,
  rail       text NOT NULL,
  day        date NOT NULL,
  -- Who wrote it: the rail simulator, or payout-svc for a sandbox (D39).
  source     text NOT NULL CHECK (source IN ('rail-simulator', 'payout-svc')),
  lines      integer NOT NULL CHECK (lines >= 0),
  fetched_at timestamptz NOT NULL DEFAULT now(),
  -- A day's statement is read once: what the rail said then stands.
  UNIQUE (rail, day)
);

CREATE TABLE rail_statement_lines (
  statement_id uuid NOT NULL REFERENCES statements (id),
  line_no      integer NOT NULL CHECK (line_no >= 1),
  rail         text NOT NULL,
  rail_id      text NOT NULL,
  -- Ours, as the rail wrote it back: not always one we know.
  reference    text NOT NULL,
  amount       bigint NOT NULL CHECK (amount > 0),
  currency     text NOT NULL,
  at           timestamptz NOT NULL,
  PRIMARY KEY (statement_id, line_no)
);
CREATE INDEX rail_statement_lines_reference ON rail_statement_lines (rail, reference);

-- The last match of a day; matched again, it is replaced.
CREATE TABLE day_matches (
  rail       text NOT NULL,
  day        date NOT NULL,
  -- Statement lines, and our payments of the day that no line has.
  items      integer NOT NULL CHECK (items >= 0),
  matched    integer NOT NULL CHECK (matched >= 0 AND matched <= items),
  exceptions integer NOT NULL CHECK (exceptions >= 0),
  matched_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (rail, day)
);

-- An exception, for finance to settle (D38).
CREATE TABLE recon_cases (
  id           uuid PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('missing_on_rail', 'missing_in_ledger',
                 'amount_mismatch', 'duplicate_on_rail', 'status_mismatch')),
  rail         text NOT NULL,
  day          date NOT NULL,
  -- What it is about: our reference, `transfer:<id>`, or `rail:<rail id>`.
  subject      text NOT NULL,
  transfer_id  uuid,
  reference    text,
  rail_id      text,
  -- What may be wrong, in the rail's currency: what the rail says, or we do.
  amount       bigint NOT NULL CHECK (amount > 0),
  currency     text NOT NULL,
  -- For an amount mismatch: the other side's amount.
  expected     bigint CHECK (expected > 0),
  -- What each side says, in words; never a name.
  detail       text NOT NULL,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'taken', 'resolved')),
  owner        text,
  due_at       timestamptz NOT NULL,
  opened_at    timestamptz NOT NULL DEFAULT now(),
  taken_at     timestamptz,
  resolved_at  timestamptz,
  resolution   text CHECK (resolution IN ('explained', 'adjusted')),
  reason       text,
  version      integer NOT NULL DEFAULT 1,
  -- Matched again, the same exception is the same case.
  UNIQUE (kind, rail, subject),
  CHECK ((status = 'open') = (owner IS NULL)),
  CHECK ((status = 'resolved') = (resolution IS NOT NULL AND resolved_at IS NOT NULL))
);
CREATE INDEX recon_cases_queue ON recon_cases (due_at) WHERE status <> 'resolved';

-- Money moved to settle a case: one person proposes, another approves (D37).
CREATE TABLE recon_adjustments (
  id              uuid PRIMARY KEY,
  case_id         uuid NOT NULL REFERENCES recon_cases (id),
  -- loss: the rail's float holds less than the books say; gain: more.
  direction       text NOT NULL CHECK (direction IN ('loss', 'gain')),
  amount          bigint NOT NULL CHECK (amount > 0),
  currency        text NOT NULL,
  reason          text NOT NULL,
  proposed_by     text NOT NULL,
  proposed_at     timestamptz NOT NULL DEFAULT now(),
  status          text NOT NULL DEFAULT 'proposed'
                    CHECK (status IN ('proposed', 'approved', 'rejected')),
  decided_by      text,
  decided_at      timestamptz,
  decision_reason text,
  -- The ledger's entry, once approved.
  entry_id        uuid UNIQUE,
  CHECK (decided_by IS NULL OR decided_by <> proposed_by),
  CHECK ((status = 'proposed') = (decided_by IS NULL)),
  CHECK ((status = 'approved') = (entry_id IS NOT NULL))
);
-- One at a time for a case, and at most one that moved money.
CREATE UNIQUE INDEX recon_adjustments_live ON recon_adjustments (case_id)
  WHERE status IN ('proposed', 'approved');

-- Down Migration
DROP TABLE recon_adjustments;
DROP TABLE recon_cases;
DROP TABLE day_matches;
DROP TABLE rail_statement_lines;
DROP TABLE statements;
