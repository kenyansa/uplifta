// Payments that need a person (ADR-0005): the rail could not say what became
// of them, or said something odd. One person looks at the rail's portal or
// statement and says what happened, another agrees. Then, and only then, the
// payment goes on.
import { recordAudit } from "@uplifta/audit-client";
import { withTransaction, type Pool, type PoolClient, type Queryable } from "@uplifta/db";
import { HttpProblem } from "@uplifta/service";
import { PRODUCER } from "./batches.ts";
import {
  addAttempt,
  moveTransfer,
  transfersById,
  type Attempt,
  type AttemptStatus,
  type Transfer,
} from "./transfers.ts";

/** It arrived; or it did not, and is paid again; or it did not, and is given up. */
export const OUTCOMES = ["paid", "pay_again", "not_paid"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export interface Resolution {
  id: string;
  transferId: string;
  outcome: Outcome;
  railId: string | null;
  reason: string;
  proposedBy: string;
  proposedAt: Date;
  decision: "approved" | "rejected" | null;
  decidedBy: string | null;
  decidedAt: Date | null;
}
const RESOLUTION = `id, transfer_id AS "transferId", outcome, rail_id AS "railId", reason,
  proposed_by AS "proposedBy", proposed_at AS "proposedAt", decision,
  decided_by AS "decidedBy", decided_at AS "decidedAt"`;

export interface PastAttempt extends Pick<
  Attempt,
  "id" | "number" | "reference" | "submittedAt" | "railId" | "failureCode" | "asks"
> {
  status: AttemptStatus;
  endedAt: Date | null;
}

export async function transferById(db: Queryable, id: string): Promise<Transfer> {
  const [found] = await transfersById(db, [id]);
  if (found === undefined) throw new HttpProblem(404, "transfer_not_found");
  return found;
}

export async function attemptsOf(
  db: Queryable,
  transferId: string,
  lock = "",
): Promise<PastAttempt[]> {
  const { rows } = await db.query<PastAttempt>(
    `SELECT id, number, reference, status, submitted_at AS "submittedAt", ended_at AS "endedAt",
            rail_id AS "railId", failure_code AS "failureCode", asks
       FROM transfer_attempts WHERE transfer_id = $1 ORDER BY number ${lock}`,
    [transferId],
  );
  return rows;
}

export async function resolutionsOf(db: Queryable, transferId: string): Promise<Resolution[]> {
  const { rows } = await db.query<Resolution>(
    `SELECT ${RESOLUTION} FROM transfer_resolutions WHERE transfer_id = $1
      ORDER BY proposed_at, id`,
    [transferId],
  );
  return rows;
}

export async function resolutionById(db: Queryable, id: string): Promise<Resolution> {
  const { rows } = await db.query<Resolution>(
    `SELECT ${RESOLUTION} FROM transfer_resolutions WHERE id = $1`,
    [id],
  );
  if (rows[0] === undefined) throw new HttpProblem(404, "resolution_not_found");
  return rows[0];
}

/** Who waits for a person, the oldest first. */
export async function reviews(
  db: Queryable,
  filter: {
    countries: readonly string[] | null;
    programmes: readonly string[] | null;
    after: string | null;
    limit: number;
  },
): Promise<Transfer[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT t.id FROM transfers t JOIN payout_batches b ON b.id = t.batch_id
      WHERE t.status = 'manual_review'
        AND ($1::text[] IS NULL OR b.country = ANY ($1))
        AND ($2::text[] IS NULL OR b.programme_id::text = ANY ($2))
        AND ($3::uuid IS NULL OR t.id > $3)
      ORDER BY t.id LIMIT $4`,
    [filter.countries, filter.programmes, filter.after, filter.limit],
  );
  const found = await transfersById(
    db,
    rows.map(({ id }) => id),
  );
  return found.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Refuses what cannot be true, or could pay somebody twice. */
async function check(
  client: PoolClient,
  transfer: Transfer,
  attempts: readonly PastAttempt[],
  { outcome, railId }: Pick<Resolution, "outcome" | "railId">,
): Promise<void> {
  if (transfer.status !== "manual_review") throw new HttpProblem(409, "not_in_review");
  const known = attempts.filter((attempt) => attempt.railId !== null);
  if (outcome !== "paid") {
    if (known.length > 0) {
      throw new HttpProblem(409, "already_paid", "The rail gave this payment an id: it was paid.");
    }
    return;
  }
  if (known.length > 0 && !known.some((attempt) => attempt.railId === railId)) {
    throw new HttpProblem(409, "other_rail_id", "The rail told us another id for this payment.");
  }
  const { rows } = await client.query(
    "SELECT FROM transfer_attempts WHERE rail = $1 AND rail_id = $2 AND transfer_id <> $3",
    [transfer.rail, railId, transfer.id],
  );
  if (rows.length > 0) {
    throw new HttpProblem(
      409,
      "rail_id_taken",
      "That id belongs to another beneficiary's payment.",
    );
  }
}

async function lockTransfer(client: PoolClient, id: string) {
  await client.query("SELECT FROM transfers WHERE id = $1 FOR UPDATE", [id]);
  return {
    transfer: await transferById(client, id),
    attempts: await attemptsOf(client, id, "FOR UPDATE"),
  };
}

const audited = (resolution: Resolution) => ({
  id: resolution.id,
  transfer_id: resolution.transferId,
  outcome: resolution.outcome,
  rail_id: resolution.railId,
  proposed_by: resolution.proposedBy,
  decision: resolution.decision,
  decided_by: resolution.decidedBy,
});
const audit = (
  client: PoolClient,
  action: string,
  by: string,
  before: Resolution | null,
  after: Resolution,
) =>
  recordAudit(client, {
    producer: PRODUCER,
    actor: { type: "user", id: by },
    action: `payout_resolution.${action}`,
    target: { type: "payout_resolution", id: after.id },
    targetVersion: before === null ? 1 : 2,
    before: before && audited(before),
    after: audited(after),
    reason: after.reason,
  });

/** One person says what happened, and how they know. Nothing changes yet. */
export const propose = (
  pool: Pool,
  wanted: Pick<Resolution, "id" | "transferId" | "outcome" | "railId" | "reason">,
  by: string,
): Promise<Resolution> =>
  withTransaction(pool, async (client) => {
    const { id, transferId, outcome, railId, reason } = wanted;
    const { transfer, attempts } = await lockTransfer(client, transferId);
    const { rows } = await client.query<Resolution>(
      `SELECT ${RESOLUTION} FROM transfer_resolutions
        WHERE id = $1 OR (transfer_id = $2 AND decision IS NULL)`,
      [id, transferId],
    );
    const [there] = rows;
    if (there !== undefined) {
      const same =
        there.id === id &&
        there.transferId === transferId &&
        there.outcome === outcome &&
        there.railId === railId &&
        there.proposedBy === by;
      if (same) return there;
      throw new HttpProblem(409, "resolution_waiting", "Somebody has proposed something already.");
    }
    await check(client, transfer, attempts, wanted);
    await client.query(
      `INSERT INTO transfer_resolutions (id, transfer_id, outcome, rail_id, reason, proposed_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, transferId, outcome, railId, reason, by],
    );
    const made = await resolutionById(client, id);
    await audit(client, "proposed", by, null, made);
    return made;
  });

/** Another person agrees, and it is done; or somebody turns it down. */
export const decide = (
  pool: Pool,
  id: string,
  decision: "approved" | "rejected",
  by: string,
): Promise<Resolution> =>
  withTransaction(pool, async (client) => {
    const { transferId } = await resolutionById(client, id);
    const { transfer, attempts } = await lockTransfer(client, transferId);
    const before = await resolutionById(client, id);
    if (before.decision !== null) {
      if (before.decision === decision) return before;
      throw new HttpProblem(409, "already_decided");
    }
    if (decision === "approved") {
      if (before.proposedBy === by) {
        throw new HttpProblem(403, "proposer_cannot_approve", "Somebody else has to approve this.");
      }
      // Again: the rail may have spoken since.
      await check(client, transfer, attempts, before);
    }
    await client.query(
      `UPDATE transfer_resolutions SET decision = $2, decided_by = $3, decided_at = now()
        WHERE id = $1`,
      [id, decision, by],
    );
    const after = await resolutionById(client, id);
    await audit(client, decision, by, before, after);
    if (decision === "approved") await carryOut(client, transfer, attempts, after);
    return after;
  });

async function carryOut(
  client: PoolClient,
  transfer: Transfer,
  attempts: readonly PastAttempt[],
  { outcome, railId }: Resolution,
): Promise<void> {
  if (outcome === "paid") {
    if (!attempts.some((attempt) => attempt.railId === railId)) {
      // The one that nobody knew about, or else the last.
      const paid = attempts.find(({ status }) => status !== "failed") ?? attempts.at(-1);
      await client.query(
        `UPDATE transfer_attempts SET rail_id = $2, ask_at = NULL,
                ended_at = coalesce(ended_at, now()),
                status = CASE status WHEN 'failed' THEN status ELSE 'confirmed' END
          WHERE id = $1`,
        [paid?.id, railId],
      );
    }
    await moveTransfer(client, transfer, "confirmed", "resolved_by_people");
    return;
  }
  await client.query(
    `UPDATE transfer_attempts SET status = 'failed', failure_code = 'resolved_not_paid',
            ended_at = now(), ask_at = NULL
      WHERE transfer_id = $1 AND status <> 'failed'`,
    [transfer.id],
  );
  if (outcome === "not_paid") {
    await moveTransfer(client, transfer, "failed", "resolved_not_paid");
    return;
  }
  await addAttempt(client, transfer);
  await moveTransfer(client, transfer, "funds_reserved", "resolved_pay_again");
}
