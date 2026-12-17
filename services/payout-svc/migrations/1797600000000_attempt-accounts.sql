-- Up Migration

-- Which of our accounts at the rail sent it. A rail shows a payment to nobody
-- else, so its "not found" counts only for that account. Empty for what was
-- sent before this: nobody can say who sent it, so a person has to look.
ALTER TABLE transfer_attempts ADD COLUMN account text;

-- Down Migration

ALTER TABLE transfer_attempts DROP COLUMN account;
