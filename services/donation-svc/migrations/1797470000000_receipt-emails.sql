-- Up Migration
-- Where to send the receipt (ADR-0008). Encrypted, and sent to nobody but
-- notify-svc when it asks for one gift's receipt.
ALTER TABLE donations ADD COLUMN receipt_email text;
ALTER TABLE monthly_gifts ADD COLUMN receipt_email text;

-- Down Migration
ALTER TABLE monthly_gifts DROP COLUMN receipt_email;
ALTER TABLE donations DROP COLUMN receipt_email;
