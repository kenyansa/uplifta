-- Up Migration
CREATE TABLE widgets (
  id bigint PRIMARY KEY,
  amount_minor bigint NOT NULL,
  ratio numeric NOT NULL
);

-- Down Migration
DROP TABLE widgets;
