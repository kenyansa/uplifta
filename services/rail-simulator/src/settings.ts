// How each simulated rail behaves, and misbehaves (spec §8.4).
import { recordAudit, type AuditEntry } from "@uplifta/audit-client";
import { RAILS, type Rail } from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { z } from "zod";

/** How many payments out of a hundred it happens to. */
const percent = z.number().int().min(0).max(100);

export const settingsWire = z.strictObject({
  /** How long every answer takes. */
  latency_ms: z.number().int().min(0).max(30_000),
  /** From accepting a payment to its end. */
  settle_ms: z.number().int().min(0).max(3_600_000),
  /** The request is lost on its way: no answer, and no payment. */
  lost_requests: percent,
  /** The payment is accepted and made, but the answer never comes. */
  lost_answers: percent,
  /** The rail has too little of our money for it. */
  insufficient_float: percent,
  /** Nobody has that number. */
  unknown_accounts: percent,
  /** The account belongs to somebody else. */
  wrong_names: percent,
  lost_callbacks: percent,
  duplicate_callbacks: percent,
  /** The result comes before the answer to the request, and "still working on it" after both. */
  early_callbacks: percent,
});
export type Settings = z.output<typeof settingsWire>;

export const DEFAULTS: Settings = {
  latency_ms: 50,
  settle_ms: 2000,
  lost_requests: 0,
  lost_answers: 0,
  insufficient_float: 0,
  unknown_accounts: 0,
  wrong_names: 0,
  lost_callbacks: 0,
  duplicate_callbacks: 0,
  early_callbacks: 0,
};

export const ALL_RAILS = Object.keys(RAILS) as [Rail, ...Rail[]];

export async function settingsOf(db: Queryable, rail: Rail): Promise<Settings> {
  const { rows } = await db.query<{ settings: object }>(
    "SELECT settings FROM rail_settings WHERE rail = $1",
    [rail],
  );
  return settingsWire.parse({ ...DEFAULTS, ...rows[0]?.settings });
}

export async function allSettings(db: Queryable): Promise<{ rail: Rail; settings: Settings }[]> {
  const { rows } = await db.query<{ rail: string; settings: object }>(
    "SELECT rail, settings FROM rail_settings",
  );
  const changed = new Map(rows.map((row) => [row.rail, row.settings]));
  return ALL_RAILS.map((rail) => ({
    rail,
    settings: settingsWire.parse({ ...DEFAULTS, ...changed.get(rail) }),
  }));
}

/** Replaces a rail's settings. Saying the same again changes nothing. */
export async function changeSettings(
  pool: Pool,
  rail: Rail,
  settings: Settings,
  actor: AuditEntry["actor"],
): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO rail_settings (rail, settings, version) VALUES ($1, $2, 0)
       ON CONFLICT (rail) DO NOTHING`,
      [rail, JSON.stringify(DEFAULTS)],
    );
    const { rows } = await client.query<{ version: number }>(
      "SELECT version FROM rail_settings WHERE rail = $1 FOR UPDATE",
      [rail],
    );
    const before = await settingsOf(client, rail);
    const names = Object.keys(DEFAULTS) as (keyof Settings)[];
    if (names.every((name) => before[name] === settings[name])) return;
    const version = (rows[0]?.version ?? 0) + 1;
    await client.query("UPDATE rail_settings SET settings = $2, version = $3 WHERE rail = $1", [
      rail,
      JSON.stringify(settings),
      version,
    ]);
    await recordAudit(client, {
      producer: "rail-simulator",
      actor,
      action: "rail_simulator.settings_changed",
      target: { type: "simulated_rail", id: rail },
      targetVersion: version,
      before,
      after: settings,
    });
  });
}
