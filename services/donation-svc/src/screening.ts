// Asking risk-svc about a gift: once when it is made, and again at each try to
// pay, when the card or phone is known but no money has moved (spec §6.3).
import { uuidV7 } from "@uplifta/contracts";
import type { Queryable } from "@uplifta/db";
import { receiptEmailOf, type Donation, type Engine } from "./donations.ts";
import type { Payer } from "./gateway.ts";
import { isLarge } from "./limits.ts";
import { RiskUnclear, type RiskOutcome, type Stage } from "./risk.ts";

/** The name of a gift's failure when we will not take it. The donor is not told which rule it was. */
export const NOT_ACCEPTED = "not_accepted";

interface Row {
  id: string;
  donation_id: string;
  stage: Stage;
  network: string | null;
  email: string | null;
  instrument: string | null;
  outcome: RiskOutcome | null;
}

/** Notes a question, in the transaction that moves the gift on. */
export async function planScreening(
  db: Queryable,
  donationId: string,
  stage: Stage,
  network: string | null,
): Promise<void> {
  await db.query(
    "INSERT INTO screenings (id, donation_id, stage, network) VALUES ($1, $2, $3, $4)",
    [uuidV7(), donationId, stage, network],
  );
}

async function latest(db: Queryable, donationId: string, stage: Stage): Promise<Row | undefined> {
  const { rows } = await db.query<Row>(
    `SELECT id, donation_id, stage, network, email, instrument, outcome FROM screenings
     WHERE donation_id = $1 AND stage = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [donationId, stage],
  );
  return rows[0];
}

/** Keeps the answer. What the question was about is not needed any more. */
async function settle(db: Queryable, id: string, outcome: RiskOutcome): Promise<void> {
  await db.query(
    `UPDATE screenings SET outcome = $2, check_after = NULL,
       network = NULL, email = NULL, instrument = NULL
     WHERE id = $1 AND outcome IS NULL`,
    [id, outcome],
  );
}

const normalEmail = (email: string) =>
  email
    .trim()
    .toLowerCase()
    // ana+1@ and ana+2@ reach the same inbox.
    .replace(/\+[^@]*(?=@)/, "");

/**
 * Asks whether a gift may go on. Without an answer a large gift waits
 * (RiskUnclear), and any other goes ahead and is asked about later (§5.7).
 */
export async function screenGift(
  engine: Engine,
  donation: Donation,
  stage: Stage,
  payer: { instrument?: string | undefined; name?: string | undefined },
): Promise<RiskOutcome> {
  const { pool, risk, fingerprints, logger } = engine;
  let row = await latest(pool, donation.id, stage);
  if (row === undefined) {
    // Made before we asked such questions.
    await planScreening(pool, donation.id, stage, null);
    row = await latest(pool, donation.id, stage);
    if (row === undefined) throw new Error(`donation ${donation.id} has no screening`);
  }
  if (row.outcome !== null) return row.outcome;
  const address = await receiptEmailOf(engine, donation.id);
  const email = address === null ? null : fingerprints.index(`email:${normalEmail(address)}`);
  const instrument =
    payer.instrument === undefined ? null : fingerprints.index(`instrument:${payer.instrument}`);
  const large = isLarge(donation.amount);
  try {
    const outcome = await risk.screen({
      screeningId: row.id,
      stage,
      donationId: donation.id,
      donorId: donation.donorId,
      method: engine.gateways[donation.gateway].method,
      amount: donation.amount,
      network: row.network,
      email,
      instrument,
      fullName: large ? (payer.name ?? null) : null,
      late: false,
      payment: null,
    });
    await settle(pool, row.id, outcome);
    return outcome;
  } catch (error) {
    if (!(error instanceof RiskUnclear) || large) throw error;
    logger.warn({ err: error, donation_id: donation.id }, "gift goes ahead, to be screened later");
    await pool.query(
      `UPDATE screenings SET email = $2, instrument = $3, check_after = now() + interval '30 seconds'
       WHERE id = $1 AND outcome IS NULL`,
      [row.id, email, instrument],
    );
    return "allow";
  }
}

/** What to tell the gateway's `confirm` once it knows who pays: undefined to go on. */
export const screenPayer = (engine: Engine, donation: Donation) => async (payer: Payer) => {
  try {
    const outcome = await screenGift(engine, donation, "payment", payer);
    return outcome === "block" ? ({ outcome: "refused", code: NOT_ACCEPTED } as const) : undefined;
  } catch (error) {
    if (!(error instanceof RiskUnclear)) throw error;
    engine.logger.error({ err: error, donation_id: donation.id }, "large gift not screened");
    return { outcome: "not_ready", code: "try_later" } as const;
  }
};

const PAID = new Set(["succeeded", "refund_pending", "refunded", "disputed"]);

/** Asks about a gift that went ahead without an answer. */
export async function screenLate(
  engine: Engine,
  id: string,
  find: (donationId: string) => Promise<Donation>,
): Promise<void> {
  const { pool, risk, logger } = engine;
  const { rows } = await pool.query<Row>(
    `SELECT id, donation_id, stage, network, email, instrument, outcome
     FROM screenings WHERE id = $1 AND outcome IS NULL`,
    [id],
  );
  const [row] = rows;
  if (row === undefined) return;
  const donation = await find(row.donation_id);
  const outcome = await risk.screen({
    screeningId: row.id,
    stage: row.stage,
    donationId: donation.id,
    donorId: donation.donorId,
    method: engine.gateways[donation.gateway].method,
    amount: donation.amount,
    network: row.network,
    email: row.email,
    instrument: row.instrument,
    fullName: null,
    late: true,
    payment:
      row.stage === "gift"
        ? null
        : PAID.has(donation.status)
          ? "paid"
          : donation.status === "failed"
            ? "declined"
            : null,
  });
  await settle(pool, row.id, outcome);
  if (outcome === "block") {
    // Nobody may undo a payment on a rule's word: an analyst sees it, and
    // finance can refund it.
    logger.warn({ donation_id: donation.id }, "a gift that went ahead would have been blocked");
  }
}
