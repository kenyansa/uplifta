-- Up Migration
-- The double-entry ledger (spec §7). The rules that keep the books right
-- are enforced here, so no bug in the service can break them:
--   * an entry balances per currency, or its transaction does not commit;
--   * accounts, rates, entries and lines are never changed or deleted;
--   * a posting is booked once per (source_type, source_id, posting_kind).
-- The migration runs as ledger_svc_owner. The service connects as ledger_svc,
-- whose privileges are granted at the end (infra/README.md, "Databases").

-- The currencies of packages/money; a test keeps the two lists the same.
CREATE DOMAIN currency_code AS text
  CONSTRAINT currency_code_check CHECK (VALUE IN (
    'USD', 'GBP', 'EUR', 'JPY', 'CAD', 'AUD', 'CHF', 'KES', 'UGX', 'TZS', 'MWK', 'BWP'
  ));

CREATE TABLE accounts (
  -- The account code in contracts: gateway_receivable:GBP, fx_clearing.
  code         text PRIMARY KEY
               CHECK (code ~ '^[a-z][a-z_]*(:[A-Za-z0-9][A-Za-z0-9_-]*)*$' AND length(code) <= 200),
  type         text NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'income', 'expense')),
  -- The side that increases the account.
  normal_side  text NOT NULL GENERATED ALWAYS AS (
                 CASE WHEN type IN ('asset', 'expense') THEN 'debit' ELSE 'credit' END) STORED,
  -- Fund and float accounts never go below zero (LED-6), so "no" is the default.
  may_overdraw boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- Target of the foreign key that copies may_overdraw to account_balances.
  UNIQUE (code, may_overdraw)
);

-- One row per account and currency. It is written when the account is opened
-- in that currency, so there is always a row to lock before spending, and
-- lines can only be posted to a currency the account is open in.
-- A cache: the truth is the sum of the lines (LED-3).
CREATE TABLE account_balances (
  account_code text NOT NULL,
  currency     currency_code NOT NULL,
  may_overdraw boolean NOT NULL,
  -- Minor units, positive on the account's normal side.
  balance      bigint NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_code, currency),
  FOREIGN KEY (account_code, may_overdraw) REFERENCES accounts (code, may_overdraw),
  CONSTRAINT account_balances_not_overdrawn CHECK (balance >= 0 OR may_overdraw)
);

-- Rate snapshots (ADR-0003 §7): 1 from_currency = numerator / denominator
-- to_currency, as an exact ratio.
CREATE TABLE fx_rates (
  id            text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 100),
  from_currency currency_code NOT NULL,
  to_currency   currency_code NOT NULL,
  numerator     bigint NOT NULL CHECK (numerator > 0),
  denominator   bigint NOT NULL CHECK (denominator > 0),
  -- Where the rate came from: "seed", or a provider's name.
  source        text NOT NULL CHECK (source <> ''),
  -- When the source quoted it.
  as_of         timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (from_currency <> to_currency)
);
CREATE INDEX fx_rates_latest ON fx_rates (from_currency, to_currency, as_of DESC);

CREATE TABLE journal_entries (
  id           uuid PRIMARY KEY,
  source_type  text NOT NULL CHECK (source_type ~ '^[a-z][a-z_]*$'),
  source_id    text NOT NULL CHECK (length(source_id) BETWEEN 1 AND 200),
  posting_kind text NOT NULL CHECK (posting_kind ~ '^[a-z][a-z_]*$'),
  fx_rate_id   text REFERENCES fx_rates (id),
  posted_at    timestamptz NOT NULL DEFAULT now(),
  -- The transaction that posted the entry: lines may only be added by it.
  posted_xact  xid8 NOT NULL DEFAULT pg_current_xact_id(),
  CONSTRAINT journal_entries_posting_key UNIQUE (source_type, source_id, posting_kind)
);

CREATE TABLE journal_lines (
  entry_id     uuid NOT NULL REFERENCES journal_entries (id),
  line_no      integer NOT NULL CHECK (line_no > 0),
  account_code text NOT NULL,
  currency     currency_code NOT NULL,
  side         text NOT NULL CHECK (side IN ('debit', 'credit')),
  -- Minor units. Always positive; the side says which way it moves.
  amount       bigint NOT NULL CHECK (amount > 0),
  PRIMARY KEY (entry_id, line_no),
  CONSTRAINT journal_lines_account_open
    FOREIGN KEY (account_code, currency) REFERENCES account_balances (account_code, currency)
);
-- For account statements and for checking balances against their lines.
CREATE INDEX journal_lines_account ON journal_lines (account_code, currency, entry_id);

-- Runs at commit for every new entry and every new line (LED-1). On entries,
-- because an entry without lines must fail; on lines, so nothing can be added
-- after a check that has already passed.
CREATE FUNCTION check_journal_entry() RETURNS trigger
LANGUAGE plpgsql
-- pg_temp last: a temporary table must never stand in for a real one.
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  checked_id uuid;
  entry      public.journal_entries;
  line_count bigint;
  currencies bigint;
  unbalanced text;
BEGIN
  IF TG_TABLE_NAME = 'journal_entries' THEN
    checked_id := NEW.id;
  ELSE
    checked_id := NEW.entry_id;
  END IF;

  SELECT * INTO STRICT entry FROM public.journal_entries WHERE id = checked_id;
  IF entry.posted_xact <> pg_current_xact_id() THEN
    RAISE EXCEPTION 'journal entry % is already posted; correct it with a reversing entry', checked_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_entry_closed';
  END IF;

  -- sum(bigint) is numeric, so the totals cannot overflow.
  SELECT coalesce(sum(n), 0), count(*),
         string_agg(currency || ' by ' || net, ', ' ORDER BY currency) FILTER (WHERE net <> 0)
    INTO line_count, currencies, unbalanced
    FROM (SELECT currency::text AS currency, count(*) AS n,
                 sum(CASE side WHEN 'debit' THEN amount::numeric ELSE -amount::numeric END) AS net
            FROM public.journal_lines WHERE entry_id = checked_id GROUP BY currency) totals;

  IF line_count < 2 THEN
    RAISE EXCEPTION 'journal entry % has % line(s); it needs at least two', checked_id, line_count
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_entry_min_lines';
  END IF;
  IF unbalanced IS NOT NULL THEN
    RAISE EXCEPTION 'journal entry % does not balance: debits exceed credits in %', checked_id, unbalanced
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_entry_balanced';
  END IF;
  -- Every conversion records its rate (LED-4, §5.1).
  IF currencies > 1 AND entry.fx_rate_id IS NULL THEN
    RAISE EXCEPTION 'journal entry % converts between currencies without an fx rate', checked_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_entry_fx_rate';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER journal_entry_checked
  AFTER INSERT ON journal_entries DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_journal_entry();
CREATE CONSTRAINT TRIGGER journal_entry_checked
  AFTER INSERT ON journal_lines DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_journal_entry();

-- The service has no privilege to change these rows; the triggers also stop
-- the owner, a later migration included. Statement-level, so they fire even
-- when no row matches.
CREATE FUNCTION reject_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % refused', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation', HINT = 'Correct the books with a reversing entry.';
END;
$$;

CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON accounts
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON fx_rates
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON journal_entries
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON journal_lines
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();

-- Exactly what the service needs. Left out of the column lists, so they always
-- take their defaults: timestamps, posted_xact and an opening balance.
GRANT SELECT ON accounts, account_balances, fx_rates, journal_entries, journal_lines TO ledger_svc;
GRANT INSERT (code, type, may_overdraw) ON accounts TO ledger_svc;
GRANT INSERT (account_code, currency, may_overdraw) ON account_balances TO ledger_svc;
GRANT UPDATE (balance, updated_at) ON account_balances TO ledger_svc;
GRANT INSERT (id, from_currency, to_currency, numerator, denominator, source, as_of)
  ON fx_rates TO ledger_svc;
GRANT INSERT (id, source_type, source_id, posting_kind, fx_rate_id) ON journal_entries TO ledger_svc;
GRANT INSERT ON journal_lines TO ledger_svc;

-- Down Migration
DROP TABLE journal_lines, journal_entries, fx_rates, account_balances, accounts;
DROP FUNCTION check_journal_entry, reject_change;
DROP DOMAIN currency_code;
