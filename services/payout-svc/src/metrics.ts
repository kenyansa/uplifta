// What Grafana and the alert rules know of payouts (§13.1). Each figure is read
// from the database when Prometheus asks, so it is the same after a restart:
// counters kept in memory would start again from nothing, and a chaos run
// restarts payout-svc often. Labels are rails, statuses and kinds only.
import { RAILS, type Rail } from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import { Gauge, type Registry } from "prom-client";

/** Every status a payment can have (migrations/…book-outcomes.sql). */
export const TRANSFER_STATUSES = [
  "pending",
  "held",
  "cancelled",
  "funds_reserved",
  "risk_cleared",
  "submitted",
  "accepted_by_rail",
  "unknown",
  "confirmed",
  "failed",
  "manual_review",
  "booked",
  "reserve_released",
] as const;

/** How an attempt ended, of those that have. */
const ENDINGS = ["confirmed", "failed"] as const;
const STOP_KINDS = ["programme", "country", "rail"] as const;

const rails = () => Object.keys(RAILS) as Rail[];

export function registerPayoutMetrics(registry: Registry, pool: Pool): void {
  new Gauge({
    name: "payout_transfers",
    help: "Payments in each state of the saga, by rail",
    labelNames: ["rail", "status"] as const,
    registers: [registry],
    async collect() {
      const { rows } = await pool.query<{ rail: string; status: string; count: number }>(
        "SELECT rail, status, count(*)::integer AS count FROM transfers GROUP BY rail, status",
      );
      // Every rail and state, at 0 where there is none, so that charts start at 0.
      for (const rail of rails()) {
        for (const status of TRANSFER_STATUSES) this.set({ rail, status }, 0);
      }
      for (const { rail, status, count } of rows) this.set({ rail, status }, count);
    },
  });

  new Gauge({
    name: "payout_attempts_ended",
    help: "Attempts the rail has answered for good, ever, by rail and outcome; rises only",
    labelNames: ["rail", "outcome"] as const,
    registers: [registry],
    async collect() {
      const { rows } = await pool.query<{ rail: string; status: string; count: number }>(
        `SELECT rail, status, count(*)::integer AS count FROM transfer_attempts
          WHERE status IN ('confirmed', 'failed') GROUP BY rail, status`,
      );
      for (const rail of rails()) {
        for (const outcome of ENDINGS) this.set({ rail, outcome }, 0);
      }
      for (const { rail, status, count } of rows) this.set({ rail, outcome: status }, count);
    },
  });

  new Gauge({
    name: "payout_unknown_oldest_seconds",
    help: "How long the oldest attempt whose outcome is unknown has waited, by rail; 0 if none",
    labelNames: ["rail"] as const,
    registers: [registry],
    async collect() {
      const { rows } = await pool.query<{ rail: string; seconds: number }>(
        `SELECT rail, extract(epoch FROM now() - min(coalesce(submitted_at, created_at)))::float8
             AS seconds
           FROM transfer_attempts WHERE status = 'unknown' GROUP BY rail`,
      );
      for (const rail of rails()) this.set({ rail }, 0);
      for (const { rail, seconds } of rows) this.set({ rail }, seconds);
    },
  });

  new Gauge({
    name: "payout_paid_more_than_once",
    help: "Payments the rails confirmed more than once; anything but 0 is a double payment",
    registers: [registry],
    async collect() {
      const { rows } = await pool.query<{ count: number }>(
        `SELECT count(*)::integer AS count FROM (
           SELECT transfer_id FROM transfer_attempts WHERE status = 'confirmed'
            GROUP BY transfer_id HAVING count(*) > 1) twice`,
      );
      this.set(rows[0]?.count ?? 0);
    },
  });

  new Gauge({
    name: "payout_stops_active",
    help: "Kill switches in force, by kind",
    labelNames: ["kind"] as const,
    registers: [registry],
    async collect() {
      const { rows } = await pool.query<{ kind: string; count: number }>(
        `SELECT kind, count(*)::integer AS count FROM payout_stops
          WHERE lifted_at IS NULL GROUP BY kind`,
      );
      for (const kind of STOP_KINDS) this.set({ kind }, 0);
      for (const { kind, count } of rows) this.set({ kind }, count);
    },
  });
}
