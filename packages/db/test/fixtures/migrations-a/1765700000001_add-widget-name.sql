-- Up Migration
ALTER TABLE widgets ADD COLUMN name text;

-- Down Migration
ALTER TABLE widgets DROP COLUMN name;
