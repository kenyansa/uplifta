// Answers whether a gift may go on, and remembers what it was asked.
import { recordAudit } from "@uplifta/audit-client";
import {
  RiskDecisionMadeV1,
  createEvent,
  uuidV7,
  type EventOf,
  type donationEvents,
} from "@uplifta/contracts";
import { withTransaction, type Pool, type PoolClient, type Queryable } from "@uplifta/db";
import { eventTraceId } from "@uplifta/logger";
import { toMinorString, type Money } from "@uplifta/money";
import { enqueue } from "@uplifta/outbox";
import {
  BLOCK_HOURS,
  decide,
  isSmall,
  type Facts,
  type Method,
  type Outcome,
  type Stage,
} from "./rules.ts";
import { findListed } from "./sanctions.ts";

const PRODUCER = "risk-svc";

export interface Question {
  id: string;
  stage: Stage;
  donationId: string;
  donorId: string;
  method: Method;
  amount: Money;
  /** Keyed hashes, made by donation-svc. */
  network: string | null;
  email: string | null;
  instrument: string | null;
  /** Only for large gifts. Looked up and forgotten. */
  fullName: string | null;
  /** The gift went ahead without us, because we had not answered (§5.7). */
  late: boolean;
  /** For a late question, what became of the payment meanwhile. */
  payment: "paid" | "declined" | null;
}
export interface Answer {
  outcome: Outcome;
  rules: string[];
}

/**
 * A try that we blocked does not count against the next one, or whoever keeps
 * trying would never get through again. Lifting a network's block also
 * forgives what led to it.
 */
async function factsFor(db: Queryable, question: Question): Promise<Facts> {
  const { stage, method, network, email, instrument, donorId, amount, fullName } = question;
  const { rows } = await db.query<{
    from_network: number;
    with_instrument: number;
    with_email: number;
    small_declines: number;
    other_unpaid_cards: number;
    known_donor: boolean;
    network_blocked: boolean;
    disputed_card: boolean;
  }>(
    `WITH recent AS (
       SELECT s.stage, s.method, s.instrument, s.created_at, s.payment,
              coalesce(s.network = $1 AND s.created_at > (
                SELECT coalesce(max(lifted_at), '-infinity') FROM blocks WHERE network = $1
              ), false) AS by_network,
              coalesce(s.email = $2, false) AS by_email,
              s.donor_id = $4 AS by_donor,
              s.stage = 'payment' AND s.method = 'card' AND s.small
                AND s.payment = 'declined' AS small_decline,
              s.stage = 'payment' AND s.method = 'card' AND s.instrument IS DISTINCT FROM $3
                AND (s.payment IS NULL OR s.payment = 'declined') AS other_unpaid
       FROM screenings s
       WHERE s.created_at > now() - interval '1 hour' AND s.outcome <> 'block'
         AND (s.network = $1 OR s.email = $2 OR s.instrument = $3 OR s.donor_id = $4)
     )
     SELECT
       (count(*) FILTER (WHERE by_network AND stage = $5 AND method = $6
                         AND created_at > now() - interval '10 minutes'))::int AS from_network,
       (count(*) FILTER (WHERE instrument = $3 AND stage = $5))::int AS with_instrument,
       (count(*) FILTER (WHERE by_email AND stage = $5))::int AS with_email,
       greatest(count(*) FILTER (WHERE small_decline AND by_network),
                count(*) FILTER (WHERE small_decline AND by_email),
                count(*) FILTER (WHERE small_decline AND by_donor))::int AS small_declines,
       greatest(count(DISTINCT instrument) FILTER (WHERE other_unpaid AND by_network),
                count(DISTINCT instrument) FILTER (WHERE other_unpaid AND by_email),
                count(DISTINCT instrument) FILTER (WHERE other_unpaid AND by_donor)
       )::int AS other_unpaid_cards,
       EXISTS (SELECT FROM screenings WHERE donor_id = $4 AND payment = 'paid') AS known_donor,
       EXISTS (SELECT FROM blocks WHERE network = $1 AND until > now()
               AND lifted_at IS NULL) AS network_blocked,
       EXISTS (SELECT FROM screenings WHERE instrument = $3 AND method = 'card'
               AND payment = 'disputed') AS disputed_card
     FROM recent`,
    [network, email, instrument, donorId, stage, method],
  );
  const [found] = rows;
  if (found === undefined) throw new Error("no facts");
  const itself = (subject: string | null) => (subject === null ? 0 : 1);
  return {
    stage,
    method,
    amount,
    knownDonor: found.known_donor,
    networkBlocked: found.network_blocked,
    disputedCard: found.disputed_card,
    listed: fullName === null ? undefined : findListed(fullName)?.id,
    fromNetwork: found.from_network + itself(network),
    withInstrument: found.with_instrument + itself(instrument),
    withEmail: found.with_email + itself(email),
    smallDeclines: found.small_declines,
    unpaidCards: found.other_unpaid_cards + itself(instrument),
  };
}

/**
 * Decides once per question, and keeps the decision with its audit record.
 * Questions that share a network, email, card or donor wait for each other:
 * of fifty sent at one moment, each must count those before it.
 */
export async function screen(pool: Pool, question: Question): Promise<Answer> {
  const { id, network, email, instrument, donorId } = question;
  return withTransaction(pool, async (client) => {
    const subjects = [`n:${network ?? ""}`, `e:${email ?? ""}`, `i:${instrument ?? ""}`]
      .filter((subject) => subject.length > 2)
      .concat(`d:${donorId}`, `q:${id}`)
      // Always in the same order, or two of them could wait for each other for ever.
      .sort();
    for (const subject of subjects) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [subject]);
    }
    const { rows } = await client.query<Answer>(
      "SELECT outcome, rules FROM screenings WHERE id = $1",
      [id],
    );
    if (rows[0] !== undefined) return rows[0];
    const facts = await factsFor(client, question);
    const { outcome, rules, blocksNetwork } = decide(facts);
    await client.query(
      `INSERT INTO screenings (id, stage, donation_id, donor_id, method, amount, currency, small,
                               network, email, instrument, late, outcome, rules, list_entry, payment)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [
        id,
        question.stage,
        question.donationId,
        donorId,
        question.method,
        toMinorString(question.amount),
        question.amount.currency,
        isSmall(question.amount),
        network,
        email,
        instrument,
        question.late,
        outcome,
        rules,
        facts.listed ?? null,
        question.payment,
      ],
    );
    await record(client, question, { outcome, rules });
    if (blocksNetwork && network !== null && !facts.networkBlocked) {
      await blockNetwork(client, network, id);
    }
    return { outcome, rules };
  });
}

/** Every decision is audited, also a yes: later someone may ask why a gift was let through. */
async function record(client: PoolClient, question: Question, answer: Answer): Promise<void> {
  const { id, donationId, stage, late } = question;
  await recordAudit(client, {
    producer: PRODUCER,
    actor: { type: "service", id: PRODUCER },
    action: `donation.risk_${answer.outcome}`,
    target: { type: "donation", id: donationId },
    before: null,
    after: { id, donation_id: donationId, stage, late, ...answer },
    reason: answer.rules.length === 0 ? "No rule applied." : answer.rules.join(", "),
  });
  await enqueue(
    client,
    RiskDecisionMadeV1,
    createEvent(RiskDecisionMadeV1, {
      producer: PRODUCER,
      trace_id: eventTraceId(),
      aggregate_id: id,
      aggregate_version: 1,
      payload: { screening_id: id, donation_id: donationId, stage, late, ...answer },
    }),
  );
}

async function blockNetwork(client: PoolClient, network: string, screeningId: string) {
  const id = uuidV7();
  await client.query(
    `INSERT INTO blocks (id, network, screening_id, until)
     VALUES ($1, $2, $3, now() + make_interval(hours => $4))`,
    [id, network, screeningId, BLOCK_HOURS],
  );
  await recordAudit(client, {
    producer: PRODUCER,
    actor: { type: "service", id: PRODUCER },
    action: "network.blocked",
    target: { type: "network_block", id },
    before: null,
    after: { id, screening_id: screeningId, hours: BLOCK_HOURS },
    reason: "card_testing",
  });
}

export interface Block {
  id: string;
  screeningId: string;
  donationId: string;
  createdAt: Date;
  until: Date;
}

export async function activeBlocks(db: Queryable): Promise<Block[]> {
  const { rows } = await db.query<Block>(
    `SELECT b.id, b.screening_id AS "screeningId", s.donation_id AS "donationId",
            b.created_at AS "createdAt", b.until
     FROM blocks b JOIN screenings s ON s.id = b.screening_id
     WHERE b.until > now() AND b.lifted_at IS NULL ORDER BY b.created_at DESC LIMIT 200`,
  );
  return rows;
}

/** A person decides that a network is fine. False: there is no such block any more. */
export async function liftBlock(
  pool: Pool,
  id: string,
  by: string,
  reason: string,
): Promise<boolean> {
  return withTransaction(pool, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE blocks SET lifted_at = now(), lifted_by = $2, lift_reason = $3
       WHERE id = $1 AND lifted_at IS NULL AND until > now()`,
      [id, by, reason],
    );
    if (rowCount === 0) return false;
    await recordAudit(client, {
      producer: PRODUCER,
      actor: { type: "user", id: by },
      action: "network.unblocked",
      target: { type: "network_block", id },
      targetVersion: 2,
      before: { id, lifted: false },
      after: { id, lifted: true },
      reason,
    });
    return true;
  });
}

export interface PastDecision extends Answer {
  id: string;
  donationId: string;
  stage: Stage;
  listEntry: string | null;
  late: boolean;
  createdAt: Date;
}

/** The latest first. */
export async function decisions(
  db: Queryable,
  outcome: Outcome | undefined,
  limit: number,
): Promise<PastDecision[]> {
  const { rows } = await db.query<PastDecision>(
    `SELECT id, donation_id AS "donationId", stage, outcome, rules, list_entry AS "listEntry",
            late, created_at AS "createdAt"
     FROM screenings WHERE $1::text IS NULL OR outcome = $1
     ORDER BY created_at DESC, id DESC LIMIT $2`,
    [outcome ?? null, limit],
  );
  return rows;
}

type DonationEvent = EventOf<(typeof donationEvents)["definitions"][number]>;

/** Remembers what became of a payment we had let through. */
export async function notePayment(client: PoolClient, event: DonationEvent): Promise<void> {
  const ofGift = (change: string, where: string) =>
    client.query(
      `UPDATE screenings SET payment = ${change}
       WHERE id = (SELECT id FROM screenings
                   WHERE donation_id = $1 AND stage = 'payment' AND outcome <> 'block' AND ${where}
                   ORDER BY created_at DESC LIMIT 1)`,
      [event.payload.donation_id],
    );
  switch (event.type) {
    case "donation.payment_declined":
      await client.query(
        "UPDATE screenings SET payment = 'declined' WHERE id = $1 AND payment IS NULL",
        [event.payload.screening_id],
      );
      return;
    case "donation.succeeded":
      await ofGift("'paid'", "payment IS NULL");
      return;
    case "donation.disputed":
      await ofGift("'disputed'", "payment = 'paid'");
      return;
    case "donation.dispute_closed":
      if (event.payload.outcome === "won") await ofGift("'paid'", "payment = 'disputed'");
      return;
    case "donation.refunded":
    case "donation.refund_failed":
      return;
  }
}

/** Disputes can come months after a gift. After that, nobody needs to know where it came from. */
const FORGET_AFTER_DAYS = 180;

export async function forget(db: Queryable): Promise<void> {
  await db.query(
    `UPDATE screenings SET network = NULL, email = NULL, instrument = NULL
     WHERE created_at < now() - make_interval(days => $1)
       AND (network IS NOT NULL OR email IS NOT NULL OR instrument IS NOT NULL)`,
    [FORGET_AFTER_DAYS],
  );
  await db.query(
    `UPDATE blocks SET network = NULL
     WHERE until < now() - make_interval(days => $1) AND network IS NOT NULL`,
    [FORGET_AFTER_DAYS],
  );
}
