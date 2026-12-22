// What Grafana and the alert rules know of reconciliation (§13.1), read from
// the database when Prometheus asks. Labels are rails, kinds and states only.
import type { Pool } from "@uplifta/db";
import { Gauge, type Registry } from "prom-client";
import { CASE_KINDS } from "./match.ts";

const OPEN_STATES = ["open", "taken"] as const;

export function registerReconMetrics(registry: Registry, pool: Pool): void {
  // The rail's latest day that had anything to match: its rate is matched / items.
  const lastDay = async () =>
    (
      await pool.query<{ rail: string; items: number; matched: number }>(
        `SELECT DISTINCT ON (rail) rail, items, matched FROM day_matches
          WHERE items > 0 ORDER BY rail, day DESC`,
      )
    ).rows;
  new Gauge({
    name: "recon_last_day_items",
    help: "Payments and statement lines to match on the rail's latest day that had any",
    labelNames: ["rail"] as const,
    registers: [registry],
    async collect() {
      this.reset();
      for (const { rail, items } of await lastDay()) this.set({ rail }, items);
    },
  });
  new Gauge({
    name: "recon_last_day_matched",
    help: "Of those, how many matched all three ways",
    labelNames: ["rail"] as const,
    registers: [registry],
    async collect() {
      this.reset();
      for (const { rail, matched } of await lastDay()) this.set({ rail }, matched);
    },
  });

  new Gauge({
    name: "recon_cases_unresolved",
    help: "Reconciliation cases not yet resolved, by kind and whether someone has taken them",
    labelNames: ["kind", "status"] as const,
    registers: [registry],
    async collect() {
      const { rows } = await pool.query<{ kind: string; status: string; count: number }>(
        `SELECT kind, status, count(*)::integer AS count FROM recon_cases
          WHERE status <> 'resolved' GROUP BY kind, status`,
      );
      for (const kind of CASE_KINDS)
        for (const status of OPEN_STATES) this.set({ kind, status }, 0);
      for (const { kind, status, count } of rows) this.set({ kind, status }, count);
    },
  });

  new Gauge({
    name: "recon_cases_overdue",
    help: "Unresolved cases past their due time, by kind",
    labelNames: ["kind"] as const,
    registers: [registry],
    async collect() {
      const { rows } = await pool.query<{ kind: string; count: number }>(
        `SELECT kind, count(*)::integer AS count FROM recon_cases
          WHERE status <> 'resolved' AND due_at < now() GROUP BY kind`,
      );
      for (const kind of CASE_KINDS) this.set({ kind }, 0);
      for (const { kind, count } of rows) this.set({ kind }, count);
    },
  });
}
