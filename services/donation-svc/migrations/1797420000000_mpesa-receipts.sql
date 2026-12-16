-- Up Migration
-- M-Pesa sends the donor a receipt number of its own. It comes only with the
-- callback, so a gift settled by asking has none. One receipt pays one gift.
ALTER TABLE donations ADD COLUMN gateway_receipt text;
ALTER TABLE donations ADD UNIQUE (gateway, gateway_receipt);

-- Down Migration
ALTER TABLE donations DROP COLUMN gateway_receipt;
