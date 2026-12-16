-- Up Migration
-- What was asked about gifts, what we said, and what became of the payment
-- (spec §6.3). Addresses, emails, cards and phones come as keyed hashes, made
-- by donation-svc with a key we do not have. Names are never stored.

CREATE TABLE screenings (
  -- The asker's id for the question, so that asking twice gives one answer.
  id          uuid PRIMARY KEY,
  stage       text NOT NULL CHECK (stage IN ('gift', 'payment')),
  donation_id uuid NOT NULL,
  donor_id    uuid NOT NULL,
  method      text NOT NULL CHECK (method IN ('card', 'mpesa')),
  amount      bigint NOT NULL CHECK (amount > 0),
  currency    text NOT NULL,
  -- So little that only somebody testing a card would give it.
  small       boolean NOT NULL,
  network     text,
  email       text,
  -- The card, or the phone.
  instrument  text,
  late        boolean NOT NULL,
  outcome     text NOT NULL CHECK (outcome IN ('allow', 'verify', 'block')),
  rules       text[] NOT NULL,
  -- The entry of the sanctions list that the name is like.
  list_entry  text,
  -- What became of the payment, as far as we have heard.
  payment     text CHECK (payment IN ('declined', 'paid', 'disputed')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX screenings_network ON screenings (network, created_at);
CREATE INDEX screenings_email ON screenings (email, created_at);
CREATE INDEX screenings_instrument ON screenings (instrument, created_at);
CREATE INDEX screenings_donor ON screenings (donor_id, created_at);
CREATE INDEX screenings_donation ON screenings (donation_id, created_at);
CREATE INDEX screenings_blocked ON screenings (created_at) WHERE outcome = 'block';

-- Networks that tested cards. No card gift is taken from them for a while.
CREATE TABLE blocks (
  id           uuid PRIMARY KEY,
  network      text,
  screening_id uuid NOT NULL REFERENCES screenings (id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  until        timestamptz NOT NULL,
  lifted_at    timestamptz,
  lifted_by    text,
  lift_reason  text,
  CHECK ((lifted_at IS NULL) = (lifted_by IS NULL)),
  CHECK ((lifted_at IS NULL) = (lift_reason IS NULL))
);
CREATE INDEX blocks_network ON blocks (network, until);

-- Down Migration
DROP TABLE blocks, screenings;
