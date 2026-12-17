// Kill switches (spec §5.7): they stop new payments of a programme, a country
// or a rail at once. Payments the rail already has go on to their end.
import { recordAudit } from "@uplifta/audit-client";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { HttpProblem } from "@uplifta/service";
import { PRODUCER } from "./batches.ts";

export const STOP_KINDS = ["programme", "country", "rail"] as const;
export type StopKind = (typeof STOP_KINDS)[number];

export interface Stop {
  id: string;
  kind: StopKind;
  subject: string;
  reason: string;
  stoppedBy: string;
  stoppedAt: Date;
  liftedBy: string | null;
  liftedAt: Date | null;
}
const COLUMNS = `id, kind, subject, reason, stopped_by AS "stoppedBy", stopped_at AS "stoppedAt",
  lifted_by AS "liftedBy", lifted_at AS "liftedAt"`;

/** SQL: whether a stop applies to transfer `t` of batch `b`. */
export const STOPPED = `EXISTS (SELECT FROM payout_stops s WHERE s.lifted_at IS NULL AND
  (s.kind, s.subject) IN (('programme', b.programme_id::text), ('country', b.country),
                          ('rail', t.rail)))`;

export async function activeStops(db: Queryable): Promise<Stop[]> {
  const { rows } = await db.query<Stop>(
    `SELECT ${COLUMNS} FROM payout_stops WHERE lifted_at IS NULL ORDER BY stopped_at, id`,
  );
  return rows;
}

export async function stopById(db: Queryable, id: string): Promise<Stop> {
  const { rows } = await db.query<Stop>(`SELECT ${COLUMNS} FROM payout_stops WHERE id = $1`, [id]);
  if (rows[0] === undefined) throw new HttpProblem(404, "stop_not_found");
  return rows[0];
}

const audited = (stop: Stop) => ({
  ...stop,
  stoppedAt: stop.stoppedAt.toISOString(),
  liftedAt: null,
});

/** Stopping what is stopped already changes nothing, and gives the stop there is. */
export const stopPayouts = (
  pool: Pool,
  { id, kind, subject, reason }: Pick<Stop, "id" | "kind" | "subject" | "reason">,
  by: string,
): Promise<Stop> =>
  withTransaction(pool, async (client) => {
    const { rows } = await client.query<Stop>(
      `INSERT INTO payout_stops (id, kind, subject, reason, stopped_by)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`,
      [id, kind, subject, reason, by],
    );
    const [made] = rows;
    if (made === undefined) {
      const there = await client.query<Stop>(
        `SELECT ${COLUMNS} FROM payout_stops
          WHERE kind = $1 AND subject = $2 AND lifted_at IS NULL`,
        [kind, subject],
      );
      // Its id was used for another stop, or for one that has been lifted.
      if (there.rows[0] === undefined) throw new HttpProblem(409, "stop_conflict");
      return there.rows[0];
    }
    await recordAudit(client, {
      producer: PRODUCER,
      actor: { type: "user", id: by },
      action: "payouts.stopped",
      target: { type: "payout_stop", id },
      before: null,
      after: audited(made),
      reason,
    });
    return made;
  });

export const liftStop = (pool: Pool, id: string, reason: string, by: string): Promise<Stop> =>
  withTransaction(pool, async (client) => {
    const before = await stopById(client, id);
    const { rowCount } = await client.query(
      `UPDATE payout_stops SET lifted_by = $2, lifted_at = now(), lift_reason = $3
        WHERE id = $1 AND lifted_at IS NULL`,
      [id, by, reason],
    );
    const after = await stopById(client, id);
    if (rowCount === 0) return after;
    await recordAudit(client, {
      producer: PRODUCER,
      actor: { type: "user", id: by },
      action: "payouts.resumed",
      target: { type: "payout_stop", id },
      targetVersion: 2,
      before: audited(before),
      after: { ...audited(after), liftedBy: by, liftedAt: after.liftedAt?.toISOString() ?? null },
      reason,
    });
    return after;
  });
