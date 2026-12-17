// Reading the trail, the latest first.
import type { Queryable } from "@uplifta/db";
import { CHAIN_COLUMNS, type ChainRow } from "./chain.ts";

export interface EventFilter {
  targetId: string | null;
  actorId: string | null;
  /** Only rows older than this one. */
  before: bigint | null;
  limit: number;
}

export async function auditEvents(
  db: Queryable,
  { targetId, actorId, before, limit }: EventFilter,
): Promise<(ChainRow & { hash: string })[]> {
  const { rows } = await db.query<ChainRow & { hash: string }>(
    `SELECT ${CHAIN_COLUMNS}, hash FROM audit_events
      WHERE ($1::text IS NULL OR target_id = $1)
        AND ($2::text IS NULL OR actor_id = $2)
        AND ($3::bigint IS NULL OR seq < $3)
      ORDER BY audit_events.seq DESC LIMIT $4`,
    [targetId, actorId, before, limit],
  );
  return rows;
}
