-- Up Migration
-- Which gift's money went to which programme. unallocated_donations is one
-- pool per currency, so by itself it cannot tell a gift for Malawi from one
-- for Kenya, nor whether a gift that is refunded has been passed on already.

-- What the books need to know of a programme. registry-svc owns the rest.
CREATE TABLE programmes (
  id         uuid PRIMARY KEY,
  country    text NOT NULL CHECK (country IN ('KE', 'UG', 'TZ', 'MW', 'BW')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX programmes_country ON programmes (country);

CREATE TABLE gifts (
  donation_id uuid PRIMARY KEY,
  currency    currency_code NOT NULL,
  -- Minor units, as everywhere.
  amount      bigint NOT NULL CHECK (amount > 0),
  -- Where the donor allows it to go (ING-4). Both empty: anywhere.
  country     text CHECK (country IN ('KE', 'UG', 'TZ', 'MW', 'BW')),
  -- No foreign key: the donor can be quicker than the registry.
  programme_id uuid,
  received_at timestamptz NOT NULL DEFAULT now(),
  -- Like account_balances, these two are a cache of gift_movements, locked
  -- before they are spent. What is in neither went back to the donor.
  available   bigint NOT NULL DEFAULT 0 CHECK (available >= 0),
  allocated   bigint NOT NULL DEFAULT 0 CHECK (allocated >= 0),
  CONSTRAINT gifts_one_restriction CHECK (country IS NULL OR programme_id IS NULL),
  -- A gift never grows: not even a dispute we win gives back more than it took.
  CONSTRAINT gifts_within_amount CHECK (available <= amount - allocated)
);
-- Money waiting, in the order it is used.
CREATE INDEX gifts_waiting ON gifts (currency, received_at, donation_id) WHERE available > 0;

CREATE TABLE allocations (
  id           uuid PRIMARY KEY,
  programme_id uuid NOT NULL REFERENCES programmes (id),
  currency     currency_code NOT NULL,
  amount       bigint NOT NULL CHECK (amount > 0),
  -- What the programme's fund received, in its own currency.
  fund_amount  bigint NOT NULL CHECK (fund_amount > 0),
  fx_rate_id   text REFERENCES fx_rates (id),
  -- Why. Empty when a gift's own restriction decided.
  reason       text CHECK (reason <> ''),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Every change to what is left of a gift, with the entry that booked it.
CREATE TABLE gift_movements (
  entry_id      uuid NOT NULL REFERENCES journal_entries (id),
  donation_id   uuid NOT NULL REFERENCES gifts (donation_id),
  -- More than zero: available again. Less: gone.
  change        bigint NOT NULL CHECK (change <> 0),
  allocation_id uuid REFERENCES allocations (id),
  -- This gift's part of what the fund received. It can be less than a cent.
  fund_amount   bigint CHECK (fund_amount >= 0),
  PRIMARY KEY (entry_id, donation_id),
  CHECK ((allocation_id IS NULL) = (fund_amount IS NULL)),
  CHECK (allocation_id IS NULL OR change < 0)
);
CREATE INDEX gift_movements_donation ON gift_movements (donation_id);

CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON programmes
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON allocations
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON gift_movements
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();

GRANT SELECT ON programmes, gifts, allocations, gift_movements TO ledger_svc;
GRANT INSERT (id, country) ON programmes TO ledger_svc;
GRANT INSERT (donation_id, currency, amount, country, programme_id) ON gifts TO ledger_svc;
GRANT UPDATE (available, allocated) ON gifts TO ledger_svc;
GRANT INSERT (id, programme_id, currency, amount, fund_amount, fx_rate_id, reason)
  ON allocations TO ledger_svc;
GRANT INSERT ON gift_movements TO ledger_svc;

-- Down Migration
DROP TABLE gift_movements, allocations, gifts, programmes;
