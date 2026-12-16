-- Up Migration
-- To see, for every payee, whether their number replaced another.
CREATE INDEX payout_instruments_replaced ON payout_instruments (beneficiary_id) WHERE NOT active;

-- Down Migration
DROP INDEX payout_instruments_replaced;
