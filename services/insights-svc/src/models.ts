// Insights' read models (§10, ADR-0014): what each event changes. Every
// update gives the same rows whatever order the events come in, so that the
// models can be dropped and built again by replay.
import { events, type EventOf } from "@uplifta/contracts";
import type { PoolClient } from "@uplifta/db";
import { toMinorString } from "@uplifta/money";

export const TOPICS = [
  "donation.events",
  "allocation.events",
  "ledger.entries",
  "registry.beneficiary.events",
  "payout.transfer.events",
  "risk.decisions",
  "recon.exceptions",
];

/**
 * Every event is parsed, so that one Insights does not use (a refund, a risk
 * decision, a photo check) is skipped rather than set aside as unknown.
 */
export const insightsEvents = events;
type Heard = EventOf<(typeof events)["definitions"][number]>;

/** The stages of §9.1 in order; a later one means the earlier were passed. */
const STAGE: Record<string, number> = {
  censused: 1,
  enrolled: 2,
  verified: 3,
  eligible: 4,
  approved: 5,
  active: 6,
  graduated: 7,
};

/** A payment that reached its beneficiary. */
export const PAID = ["confirmed", "booked"] as const;

export async function take(client: PoolClient, event: Heard): Promise<void> {
  await client.query(
    `INSERT INTO freshness (last_event_at) VALUES ($1)
     ON CONFLICT (only_row) DO UPDATE
       SET last_event_at = greatest(freshness.last_event_at, EXCLUDED.last_event_at)`,
    [event.occurred_at],
  );
  switch (event.type) {
    case "donation.succeeded": {
      const { donation_id, donor_id, amount } = event.payload;
      await client.query(
        `INSERT INTO gifts (donation_id, donor_id, amount, currency, given_at)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (donation_id) DO NOTHING`,
        [donation_id, donor_id, toMinorString(amount), amount.currency, event.occurred_at],
      );
      return;
    }
    case "allocation.made": {
      const { allocation_id, programme_id, country, gifts } = event.payload;
      await programme(client, programme_id, country);
      for (const gift of gifts) {
        await client.query(
          `INSERT INTO gift_allocations (allocation_id, donation_id, programme_id, amount, currency,
                                         fund_amount, allocated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
          [
            allocation_id,
            gift.donation_id,
            programme_id,
            toMinorString(gift.amount),
            gift.amount.currency,
            toMinorString(gift.fund_amount),
            event.occurred_at,
          ],
        );
      }
      return;
    }
    case "allocation.reversed": {
      const p = event.payload;
      await programme(client, p.programme_id, p.country);
      await client.query(
        `INSERT INTO allocation_reversals (refund_id, allocation_id, donation_id, programme_id,
                                           amount, currency, fund_amount)
         VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
        [
          p.refund_id,
          p.allocation_id,
          p.donation_id,
          p.programme_id,
          toMinorString(p.amount),
          p.amount.currency,
          toMinorString(p.fund_amount),
        ],
      );
      return;
    }
    case "ledger.entry.posted": {
      const { source_type, posting_kind, lines } = event.payload;
      for (const line of lines) {
        const minor = toMinorString(line.amount);
        await client.query(
          `INSERT INTO ledger_flows (source_type, posting_kind, account_code, currency, debits,
                                     credits)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (source_type, posting_kind, account_code, currency) DO UPDATE
             SET debits = ledger_flows.debits + EXCLUDED.debits,
                 credits = ledger_flows.credits + EXCLUDED.credits`,
          [
            source_type,
            posting_kind,
            line.account,
            line.amount.currency,
            line.side === "debit" ? minor : "0",
            line.side === "credit" ? minor : "0",
          ],
        );
      }
      return;
    }
    case "registry.beneficiary_enrolled": {
      const { beneficiary_id, programme_id, country } = event.payload;
      await programme(client, programme_id, country);
      await reached(client, beneficiary_id, programme_id, country, "enrolled", event.occurred_at);
      return;
    }
    case "registry.beneficiary_changed": {
      const { beneficiary_id, programme_id, country, status } = event.payload;
      await programme(client, programme_id, country);
      await reached(client, beneficiary_id, programme_id, country, status, event.occurred_at);
      await client.query(
        `UPDATE beneficiaries SET status = $2, version = $3
          WHERE beneficiary_id = $1 AND version < $3`,
        [beneficiary_id, status, event.aggregate_version],
      );
      return;
    }
    case "payout.transfer_changed": {
      const p = event.payload;
      await programme(client, p.programme_id, p.country);
      const paidAt = (PAID as readonly string[]).includes(p.status) ? event.occurred_at : null;
      await client.query(
        `INSERT INTO transfers (transfer_id, programme_id, country, rail, beneficiary_id, amount,
                                currency, status, version, paid_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (transfer_id) DO UPDATE SET
           status = CASE WHEN transfers.version < EXCLUDED.version
                         THEN EXCLUDED.status ELSE transfers.status END,
           version = greatest(transfers.version, EXCLUDED.version),
           paid_at = least(transfers.paid_at, EXCLUDED.paid_at)`,
        [
          p.transfer_id,
          p.programme_id,
          p.country,
          p.rail,
          p.beneficiary_id,
          toMinorString(p.amount),
          p.amount.currency,
          p.status,
          event.aggregate_version,
          paidAt,
        ],
      );
      return;
    }
    case "risk.case_changed": {
      const p = event.payload;
      await programme(client, p.programme_id, p.country);
      await client.query(
        `INSERT INTO fraud_cases (case_id, programme_id, country, subject_type, status, fraud,
                                  fraud_ids, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (case_id) DO UPDATE SET status = EXCLUDED.status, fraud = EXCLUDED.fraud,
           fraud_ids = EXCLUDED.fraud_ids, version = EXCLUDED.version
           WHERE fraud_cases.version < EXCLUDED.version`,
        [
          p.case_id,
          p.programme_id,
          p.country,
          p.subject_type,
          p.status,
          p.fraud,
          p.fraud_beneficiary_ids,
          event.aggregate_version,
        ],
      );
      return;
    }
    case "recon.case_changed": {
      const p = event.payload;
      await client.query(
        `INSERT INTO recon_cases (case_id, kind, rail, day, amount, currency, status, due_at,
                                  resolution, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (case_id) DO UPDATE SET status = EXCLUDED.status,
           resolution = EXCLUDED.resolution, version = EXCLUDED.version
           WHERE recon_cases.version < EXCLUDED.version`,
        [
          p.case_id,
          p.kind,
          p.rail,
          p.day,
          toMinorString(p.amount),
          p.amount.currency,
          p.status,
          p.due_at,
          p.resolution,
          event.aggregate_version,
        ],
      );
      return;
    }
    case "recon.run_completed": {
      const p = event.payload;
      await client.query(
        `INSERT INTO recon_runs (rail, day, items, matched, exceptions, version)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (rail, day) DO UPDATE SET items = EXCLUDED.items, matched = EXCLUDED.matched,
           exceptions = EXCLUDED.exceptions, version = EXCLUDED.version
           WHERE recon_runs.version < EXCLUDED.version`,
        [p.rail, p.day, p.items, p.matched, p.exceptions, event.aggregate_version],
      );
      return;
    }
    // Nothing Insights counts: named, so that a new kind of event must be decided on.
    case "audit.recorded":
    case "donation.disputed":
    case "donation.dispute_closed":
    case "donation.payment_declined":
    case "donation.refunded":
    case "donation.refund_failed":
    case "grievance.changed":
    case "payout.batch_changed":
    case "registry.payout_number_registered":
    case "registry.photo_checked":
    case "risk.decision_made":
      return;
  }
}

const programme = (client: PoolClient, id: string, country: string) =>
  client.query(
    "INSERT INTO programmes (programme_id, country) VALUES ($1, $2) ON CONFLICT DO NOTHING",
    [id, country],
  );

/** They got to `status`, and so to every stage before it, by `at` at the latest. */
async function reached(
  client: PoolClient,
  beneficiaryId: string,
  programmeId: string,
  country: string,
  status: string,
  at: string,
): Promise<void> {
  const stage = STAGE[status] ?? 0;
  const by = (n: number) => (stage >= n ? at : null);
  await client.query(
    `INSERT INTO beneficiaries (beneficiary_id, programme_id, country, censused_at, enrolled_at,
                                verified_at, approved_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (beneficiary_id) DO UPDATE SET
       censused_at = least(beneficiaries.censused_at, EXCLUDED.censused_at),
       enrolled_at = least(beneficiaries.enrolled_at, EXCLUDED.enrolled_at),
       verified_at = least(beneficiaries.verified_at, EXCLUDED.verified_at),
       approved_at = least(beneficiaries.approved_at, EXCLUDED.approved_at)`,
    [beneficiaryId, programmeId, country, by(1), by(2), by(3), by(5)],
  );
}
