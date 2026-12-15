import { withTransaction, type Pool } from "@uplifta/db";
import type { AnchorStore } from "./anchors.ts";
import { CHAIN_COLUMNS, GENESIS, rowHash, type ChainRow } from "./chain.ts";

export type BreakReason =
  /** The row's contents do not match its hash: it was edited. */
  | "row_changed"
  /** The row is gone. */
  | "row_missing"
  /** The row is sound in itself, but the next one was added after a different one: it was replaced. */
  | "row_replaced"
  /** The row is not the one whose hash was anchored: the chain was rewritten up to here. */
  | "anchor_mismatch";

export interface ChainBreak {
  seq: bigint;
  /** Null when the row is missing. */
  eventId: string | null;
  reason: BreakReason;
}

export interface Verification {
  intact: boolean;
  checkedRows: bigint;
  /** Anchors the chain was compared with. With none, a rewritten chain looks sound. */
  checkedAnchors: number;
  /** The last row, when the chain is intact and not empty. */
  head: { seq: bigint; hash: string } | null;
  firstBreak: ChainBreak | null;
}

/**
 * Walks the whole chain from the first row and reports the first break. It
 * reads one snapshot, so events may be added meanwhile.
 */
export async function verifyChain(
  pool: Pool,
  store: AnchorStore,
  batchSize = 1000,
): Promise<Verification> {
  // Before the snapshot: a later anchor could be for a row it does not have.
  const anchors = await store.list();
  const anchored = new Map(anchors.map((anchor) => [anchor.seq, anchor.hash]));

  return withTransaction(
    pool,
    async (client) => {
      let last: { seq: bigint; eventId: string | null; hash: string } = {
        seq: 0n,
        eventId: null,
        hash: GENESIS,
      };
      let checkedAnchors = 0;
      const broken = (seq: bigint, eventId: string | null, reason: BreakReason): Verification => ({
        intact: false,
        checkedRows: last.seq,
        checkedAnchors,
        head: null,
        firstBreak: { seq, eventId, reason },
      });

      for (;;) {
        const { rows } = await client.query<ChainRow & { hash: string }>(
          `SELECT ${CHAIN_COLUMNS}, hash FROM audit_events
           WHERE seq > $1 ORDER BY audit_events.seq LIMIT $2`,
          [last.seq, batchSize],
        );
        for (const { hash, ...row } of rows) {
          const seq = BigInt(row.seq);
          if (seq !== last.seq + 1n) return broken(last.seq + 1n, null, "row_missing");
          if (rowHash(row) !== hash) return broken(seq, row.event_id, "row_changed");
          if (row.prev_hash !== last.hash) return broken(last.seq, last.eventId, "row_replaced");
          const anchor = anchored.get(seq);
          if (anchor !== undefined) {
            if (anchor !== hash) return broken(seq, row.event_id, "anchor_mismatch");
            checkedAnchors++;
          }
          last = { seq, eventId: row.event_id, hash };
        }
        if (rows.length < batchSize) break;
      }
      if (anchors.some((anchor) => anchor.seq > last.seq)) {
        return broken(last.seq + 1n, null, "row_missing");
      }
      return {
        intact: true,
        checkedRows: last.seq,
        checkedAnchors,
        head: last.seq === 0n ? null : { seq: last.seq, hash: last.hash },
        firstBreak: null,
      };
    },
    { isolation: "repeatable read", readOnly: true },
  );
}
