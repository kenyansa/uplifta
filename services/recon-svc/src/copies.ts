// recon-svc's own copy of what payout-svc and the ledger announce (ADR-0012).
// Payments are replaced by newer news; ledger entries are only ever added.
import {
  LedgerEntryPostedV1,
  PayoutTransferChangedV1,
  PayoutTransferChangedV2,
  PayoutTransferChangedV3,
  createRegistry,
  type EventOf,
} from "@uplifta/contracts";
import type { PoolClient } from "@uplifta/db";
import { toMinorString } from "@uplifta/money";

export const TOPICS = ["payout.transfer.events", "ledger.entries"];

export const reconEvents = createRegistry([
  LedgerEntryPostedV1,
  PayoutTransferChangedV1,
  PayoutTransferChangedV2,
  PayoutTransferChangedV3,
]);
type Heard = EventOf<(typeof reconEvents)["definitions"][number]>;

/** How the ledger closes the reservation of one attempt (ledger-svc funds.ts). */
const CLOSING = { source_type: "payout_attempt", posting_kind: "reservation_closed" };
const FLOAT = /^rail_float:([a-z0-9-]+):([A-Z]{3})$/;

export async function noteNews(client: PoolClient, event: Heard): Promise<void> {
  if (event.type === "ledger.entry.posted") return noteEntry(client, event);
  const { payload } = event;
  // Newer news of the payment replaces it; older news is left out.
  const { rowCount } = await client.query(
    `INSERT INTO payments (transfer_id, batch_id, programme_id, country, rail, amount, currency,
                           status, version, changed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (transfer_id) DO UPDATE SET status = EXCLUDED.status,
       version = EXCLUDED.version, changed_at = EXCLUDED.changed_at
       WHERE payments.version < EXCLUDED.version`,
    [
      payload.transfer_id,
      payload.batch_id,
      payload.programme_id,
      payload.country,
      payload.rail,
      toMinorString(payload.amount),
      payload.amount.currency,
      payload.status,
      event.aggregate_version,
      event.occurred_at,
    ],
  );
  if (rowCount === 0 || event.version !== 3) return;
  for (const attempt of event.payload.attempts) {
    await client.query(
      `INSERT INTO payment_attempts (attempt_id, transfer_id, number, reference, status, rail_id,
                                     confirmed_at)
       VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $5 = 'confirmed' THEN $7::timestamptz END)
       ON CONFLICT (attempt_id) DO UPDATE SET status = EXCLUDED.status,
         rail_id = coalesce(EXCLUDED.rail_id, payment_attempts.rail_id),
         confirmed_at = coalesce(payment_attempts.confirmed_at, EXCLUDED.confirmed_at)`,
      [
        attempt.attempt_id,
        payload.transfer_id,
        attempt.number,
        attempt.reference,
        attempt.status,
        attempt.rail_id,
        event.occurred_at,
      ],
    );
  }
}

async function noteEntry(
  client: PoolClient,
  { payload, occurred_at: at }: EventOf<typeof LedgerEntryPostedV1>,
): Promise<void> {
  if (payload.source_type !== CLOSING.source_type) return;
  if (payload.posting_kind !== CLOSING.posting_kind) return;
  // Paid: the money left the rail's float. Released: it went back to the fund.
  const paid = payload.lines.find(({ account, side }) => side === "credit" && FLOAT.test(account));
  const [, rail = null] = paid === undefined ? [] : (FLOAT.exec(paid.account) ?? []);
  await client.query(
    `INSERT INTO ledger_closings (attempt_id, entry_id, kind, rail, amount, currency, posted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
    [
      payload.source_id,
      payload.entry_id,
      paid === undefined ? "released" : "paid",
      rail,
      paid === undefined ? null : toMinorString(paid.amount),
      paid?.amount.currency ?? null,
      at,
    ],
  );
}
