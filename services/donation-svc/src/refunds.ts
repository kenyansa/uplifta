// Who may have a gift back, and when (ADR-0007). `donations.ts` does it.
//
//                      the donor                        finance
//   with no programme  now, for some days after giving  now
//   not used yet       now                              now
//   used for payouts   a person decides                 only from the reserve
import { recordAudit } from "@uplifta/audit-client";
import { uuidV7 } from "@uplifta/contracts";
import { withTransaction, type Queryable } from "@uplifta/db";
import { HttpProblem } from "@uplifta/service";
import {
  ITSELF,
  findDonation,
  refundDonation,
  type Actor,
  type Donation,
  type Engine,
  type Restriction,
} from "./donations.ts";

export type Cause = "disbursed" | "window_passed" | "method";

export interface RefundRequest {
  id: string;
  donationId: string;
  status: "pending_admin_review" | "approved" | "declined";
  cause: Cause;
  reallocateTo: Restriction | null;
  decisionReason: string | null;
  createdAt: Date;
  decidedAt: Date | null;
}

interface Row {
  id: string;
  donation_id: string;
  status: RefundRequest["status"];
  cause: Cause;
  reallocate_to: Restriction | null;
  decision_reason: string | null;
  created_at: Date;
  decided_at: Date | null;
}
const COLUMNS =
  "id, donation_id, status, cause, reallocate_to, decision_reason, created_at, decided_at";
const read = (row: Row): RefundRequest => ({
  id: row.id,
  donationId: row.donation_id,
  status: row.status,
  cause: row.cause,
  reallocateTo: row.reallocate_to,
  decisionReason: row.decision_reason,
  createdAt: row.created_at,
  decidedAt: row.decided_at,
});

/** A gift's latest request. */
export async function latestRequest(
  db: Queryable,
  donationId: string,
): Promise<RefundRequest | undefined> {
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM refund_requests WHERE donation_id = $1
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [donationId],
  );
  return rows[0] && read(rows[0]);
}

/** What waits for a person, oldest first. */
export async function openRequests(db: Queryable): Promise<RefundRequest[]> {
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM refund_requests WHERE status = 'pending_admin_review'
     ORDER BY created_at, id LIMIT 200`,
  );
  return rows.map(read);
}

const audit = (
  db: Queryable,
  action: string,
  before: RefundRequest | null,
  after: RefundRequest,
  actor: Actor,
  reason?: string,
) =>
  recordAudit(db, {
    producer: ITSELF.id,
    actor: { type: actor.type, id: actor.id },
    action,
    target: { type: "refund_request", id: after.id },
    targetVersion: before === null ? 1 : 2,
    before,
    after,
    ...(reason === undefined ? {} : { reason }),
  });

export type Answer =
  { refund: "now"; until: Date | null } | { refund: "review"; cause: Cause } | { refund: "no" };

/** What happens if the donor asks for it back at this moment. */
export async function donorMay(engine: Engine, donation: Donation): Promise<Answer> {
  if (donation.status !== "succeeded" || donation.succeededAt === null) return { refund: "no" };
  if (!engine.gateways[donation.gateway].refundable(donation)) {
    return { refund: "review", cause: "method" };
  }
  const disbursement = await engine.ledger.disbursementOf(donation.id);
  if (disbursement === "not_started") return { refund: "now", until: null };
  if (disbursement !== null) return { refund: "review", cause: "disbursed" };
  const until = new Date(donation.succeededAt.getTime() + engine.refundWindowHours * 3_600_000);
  return until.getTime() > Date.now()
    ? { refund: "now", until }
    : { refund: "review", cause: "window_passed" };
}

const ASKED = "The donor asked for it back.";

/**
 * A donor asks for their gift back. It goes back at once where it can;
 * otherwise a person will look, and the donor can say where else it may help.
 */
export async function askForRefund(
  engine: Engine,
  donationId: string,
  donor: Actor,
  reallocateTo: Restriction | null,
): Promise<RefundRequest | undefined> {
  const donation = await findDonation(engine.pool, "id", donationId);
  if (donation === undefined) throw new HttpProblem(404, "not_found");
  const earlier = await latestRequest(engine.pool, donationId);
  if (earlier?.status === "pending_admin_review") {
    return reallocateTo === null ? earlier : prefer(engine, earlier, reallocateTo, donor);
  }
  // Asked again while it is on its way, or has arrived.
  if (donation.status === "refund_pending" || donation.status === "refunded") return undefined;
  const answer = await donorMay(engine, donation);
  if (answer.refund === "no") {
    throw new HttpProblem(
      409,
      "not_refundable",
      `A gift that is ${donation.status} cannot be refunded.`,
    );
  }
  if (answer.refund === "review")
    return request(engine, donation, answer.cause, donor, reallocateTo);
  if (reallocateTo !== null) {
    throw new HttpProblem(409, "not_in_review", "This gift can still simply go back.");
  }
  try {
    await refundDonation(engine, donationId, { reason: ASKED, actor: donor });
  } catch (error) {
    // A payout was quicker.
    if (!(error instanceof HttpProblem && error.code === "gift_disbursed")) throw error;
    return request(engine, donation, "disbursed", donor, reallocateTo);
  }
  return undefined;
}

const request = (
  engine: Engine,
  donation: Donation,
  cause: Cause,
  donor: Actor,
  reallocateTo: Restriction | null,
): Promise<RefundRequest> =>
  withTransaction(engine.pool, async (client) => {
    const { rows } = await client.query<Row>(
      `INSERT INTO refund_requests (id, donation_id, cause, reallocate_to, requested_by)
       VALUES ($1, $2, $3, $4::jsonb, $5) ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`,
      [
        uuidV7(),
        donation.id,
        cause,
        reallocateTo === null ? null : JSON.stringify(reallocateTo),
        donor.id,
      ],
    );
    if (rows[0] === undefined) {
      const other = await latestRequest(client, donation.id);
      if (other === undefined) throw new Error("the conflicting refund request is gone");
      return other;
    }
    const made = read(rows[0]);
    await audit(client, "refund_request.created", null, made, donor);
    return made;
  });

/** The donor has said where the money may help instead. Finance decides. */
const prefer = (engine: Engine, before: RefundRequest, reallocateTo: Restriction, donor: Actor) =>
  withTransaction(engine.pool, async (client) => {
    const { rows } = await client.query<Row>(
      `UPDATE refund_requests SET reallocate_to = $2::jsonb
       WHERE id = $1 AND status = 'pending_admin_review' RETURNING ${COLUMNS}`,
      [before.id, JSON.stringify(reallocateTo)],
    );
    if (rows[0] === undefined) throw new HttpProblem(409, "already_decided");
    const after = read(rows[0]);
    await audit(client, "refund_request.updated", before, after, donor);
    return after;
  });

/** Ends a gift's open request, if it has one. */
export async function decide(
  db: Queryable,
  donationId: string,
  status: "approved" | "declined",
  reason: string,
  actor: Actor,
): Promise<RefundRequest | undefined> {
  const before = await latestRequest(db, donationId);
  if (before?.status !== "pending_admin_review") return undefined;
  const { rows } = await db.query<Row>(
    `UPDATE refund_requests
     SET status = $2, decided_by = $3, decision_reason = $4, decided_at = now()
     WHERE id = $1 AND status = 'pending_admin_review' RETURNING ${COLUMNS}`,
    [before.id, status, actor.id, reason],
  );
  if (rows[0] === undefined) return undefined;
  const after = read(rows[0]);
  await audit(db, `refund_request.${status}`, before, after, actor, reason);
  return after;
}

export async function declineRequest(
  engine: Engine,
  requestId: string,
  reason: string,
  actor: Actor,
): Promise<RefundRequest> {
  return withTransaction(engine.pool, async (client) => {
    const { rows } = await client.query<Row>(
      `SELECT ${COLUMNS} FROM refund_requests WHERE id = $1 FOR UPDATE`,
      [requestId],
    );
    if (rows[0] === undefined) throw new HttpProblem(404, "not_found");
    const declined = await decide(client, rows[0].donation_id, "declined", reason, actor);
    if (declined?.id !== requestId) throw new HttpProblem(409, "already_decided");
    return declined;
  });
}
