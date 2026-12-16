-- Up Migration
-- Gifts, from the donor's first click to the last refund (spec §6). Amounts
-- are minor units. Card numbers are never here: only what PayPal tells us of
-- a card, and its token for charging it again.

-- Who gives. A guest has no subject, and a row for each gift.
CREATE TABLE donors (
  id         uuid PRIMARY KEY,
  -- The identity provider's id, for donors who sign in.
  subject    text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE monthly_gifts (
  id           uuid PRIMARY KEY,
  donor_id     uuid NOT NULL REFERENCES donors (id),
  amount       bigint NOT NULL CHECK (amount > 0),
  currency     text NOT NULL,
  restriction  jsonb NOT NULL,
  gateway      text NOT NULL,
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'lapsed', 'canceled')),
  -- The gateway's token for the saved card. Emptied once the gateway has forgotten the card.
  card_token   text,
  card_brand   text,
  card_last4   text CHECK (card_last4 ~ '^[0-9]{4}$'),
  started_on   date NOT NULL,
  -- The month being collected, named by the day it is due.
  period       date NOT NULL,
  attempt      int NOT NULL DEFAULT 1 CHECK (attempt > 0),
  -- The next charge. Empty while one is under way, and after the last.
  charge_on    date,
  version      int NOT NULL DEFAULT 1,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (status = 'active' OR charge_on IS NULL),
  CHECK (status <> 'active' OR card_token IS NOT NULL)
);
CREATE INDEX monthly_gifts_due ON monthly_gifts (charge_on) WHERE charge_on IS NOT NULL;
CREATE INDEX monthly_gifts_donor ON monthly_gifts (donor_id);

CREATE TABLE donations (
  id              uuid PRIMARY KEY,
  donor_id        uuid NOT NULL REFERENCES donors (id),
  amount          bigint NOT NULL CHECK (amount > 0),
  currency        text NOT NULL,
  schedule        text NOT NULL CHECK (schedule IN ('one_off', 'monthly')),
  restriction     jsonb NOT NULL,
  gateway         text NOT NULL,
  status          text NOT NULL DEFAULT 'created' CHECK (status IN (
                    'created', 'requires_action', 'processing', 'succeeded',
                    'failed', 'canceled', 'refunded', 'disputed')),
  -- The gateway's ids: of the order, known before any money moves, and of the payment.
  gateway_order   text,
  gateway_payment text,
  failure_code    text,
  card_brand      text,
  card_last4      text CHECK (card_last4 ~ '^[0-9]{4}$'),
  receipt_number  text UNIQUE,
  monthly_gift_id uuid REFERENCES monthly_gifts (id),
  period          date,
  -- Which request made it: a repeated Idempotency-Key finds the same gift (§5.2).
  request_key     text UNIQUE,
  request_hash    text,
  version         int NOT NULL DEFAULT 1,
  -- When to look at it again without being told. Empty: nothing is pending.
  check_after     timestamptz,
  checks          int NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  succeeded_at    timestamptz,
  UNIQUE (gateway, gateway_order),
  UNIQUE (gateway, gateway_payment),
  CHECK ((monthly_gift_id IS NULL) = (period IS NULL)),
  -- A gift that was paid has all that a receipt and a refund need.
  CHECK (status NOT IN ('succeeded', 'refunded', 'disputed')
         OR (receipt_number IS NOT NULL AND gateway_payment IS NOT NULL AND succeeded_at IS NOT NULL))
);
-- A month is collected once, however many times it is tried.
CREATE UNIQUE INDEX donations_one_per_month ON donations (monthly_gift_id, period)
  WHERE status NOT IN ('failed', 'canceled');
CREATE INDEX donations_to_check ON donations (check_after) WHERE check_after IS NOT NULL;
CREATE INDEX donations_donor ON donations (donor_id, created_at DESC);

CREATE SEQUENCE receipt_numbers;

-- `reversed` is how much of the gift this took out of the books. It can be
-- less than `amount`: a refund that settles a dispute takes nothing twice.
CREATE TABLE refunds (
  id                uuid PRIMARY KEY,
  donation_id       uuid NOT NULL REFERENCES donations (id),
  amount            bigint NOT NULL CHECK (amount > 0),
  reversed          bigint NOT NULL DEFAULT 0 CHECK (reversed BETWEEN 0 AND amount),
  status            text NOT NULL CHECK (status IN ('requested', 'completed', 'failed')),
  gateway           text NOT NULL,
  gateway_reference text,
  -- Empty for a refund made at the gateway itself.
  requested_by      text,
  reason            text,
  check_after       timestamptz,
  checks            int NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (gateway, gateway_reference)
);
-- Asked twice, refunded once.
CREATE UNIQUE INDEX refunds_one_at_a_time ON refunds (donation_id) WHERE status = 'requested';
CREATE INDEX refunds_donation ON refunds (donation_id);
CREATE INDEX refunds_to_check ON refunds (check_after) WHERE check_after IS NOT NULL;

CREATE TABLE disputes (
  id                uuid PRIMARY KEY,
  donation_id       uuid NOT NULL REFERENCES donations (id),
  amount            bigint NOT NULL CHECK (amount > 0),
  reversed          bigint NOT NULL CHECK (reversed BETWEEN 0 AND amount),
  status            text NOT NULL CHECK (status IN ('open', 'won', 'lost')),
  gateway           text NOT NULL,
  gateway_reference text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (gateway, gateway_reference)
);
CREATE INDEX disputes_donation ON disputes (donation_id);

-- Down Migration
DROP TABLE disputes, refunds, donations, monthly_gifts, donors;
DROP SEQUENCE receipt_numbers;
