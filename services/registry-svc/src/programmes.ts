import { recordAudit, type AuditEntry } from "@uplifta/audit-client";
import { PAYOUT_CURRENCY, type PayoutCountry } from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { fromMinor, minorUnitScale, toMinorString, type Money } from "@uplifta/money";
import { HttpProblem } from "@uplifta/service";
import { TEMPLATE_RULES } from "./eligibility.ts";
import type { Ledger } from "./ledger.ts";

export type Actor = AuditEntry["actor"];
const PRODUCER = "registry-svc";

/**
 * What a new programme starts with (§2 Programmes). In an emergency there is no
 * time to count everybody first, so nobody needs a closer look for that alone.
 */
export const TEMPLATES = {
  standard: { censusRequired: true, backCheckPercent: 10, minNameScore: 85 },
  emergency: { censusRequired: false, backCheckPercent: 5, minNameScore: 80 },
} as const;
export type Template = keyof typeof TEMPLATES;

export interface Programme {
  id: string;
  name: string;
  country: PayoutCountry;
  currency: (typeof PAYOUT_CURRENCY)[PayoutCountry];
  /** Its ledger accounts are open: gifts can reach it. */
  ready: boolean;
  template: Template;
  /** From when people know about it: whoever is counted later needs a closer look. */
  announcedAt: Date | null;
  version: number;
  backCheckPercent: number;
  minNameScore: number;
  createdAt: Date;
}
export interface Cycle {
  id: string;
  programmeId: string;
  country: PayoutCountry;
  name: string;
  /** What each beneficiary gets. */
  amount: Money;
  /** A day, as 2027-01-15. */
  payOn: string;
}

const PROGRAMME = `id, name, country, currency, accounts_opened_at IS NOT NULL AS ready,
  template, announced_at AS "announcedAt", version,
  back_check_percent AS "backCheckPercent", min_name_score AS "minNameScore", created_at AS "createdAt"`;

/** A name that is taken fails on its unique index, also for two at one moment. */
export async function unlessTaken<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    const { code, constraint } = error as { code?: unknown; constraint?: unknown };
    if (code !== "23505" || !String(constraint).endsWith("_name")) throw error;
    throw new HttpProblem(409, "name_taken", "Another one already has this name.");
  }
}

export async function programmes(db: Queryable): Promise<Programme[]> {
  const { rows } = await db.query<Programme>(
    `SELECT ${PROGRAMME} FROM programmes ORDER BY created_at, id`,
  );
  return rows;
}

export async function programmeById(db: Queryable, id: string): Promise<Programme> {
  const { rows } = await db.query<Programme>(`SELECT ${PROGRAMME} FROM programmes WHERE id = $1`, [
    id,
  ]);
  if (rows[0] === undefined) throw new HttpProblem(404, "programme_not_found");
  return rows[0];
}

export interface NewProgramme {
  id: string;
  name: string;
  country: PayoutCountry;
  template?: Template;
}

/** Safe to repeat with one id: `created` is false the second time. */
export async function createProgramme(
  pool: Pool,
  { id, name, country, template = "standard" }: NewProgramme,
  actor: Actor,
): Promise<{ programme: Programme; created: boolean }> {
  return unlessTaken(
    withTransaction(pool, async (client) => {
      const currency = PAYOUT_CURRENCY[country];
      const { rowCount } = await client.query(
        `INSERT INTO programmes (id, name, country, currency, template,
                                 back_check_percent, min_name_score)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO NOTHING`,
        [
          id,
          name,
          country,
          currency,
          template,
          TEMPLATES[template].backCheckPercent,
          TEMPLATES[template].minNameScore,
        ],
      );
      const programme = await programmeById(client, id);
      if (rowCount === 0) {
        const same =
          programme.name === name &&
          programme.country === country &&
          programme.template === template;
        if (!same) {
          throw new HttpProblem(409, "programme_conflict", "This id is another programme's.");
        }
        return { programme, created: false };
      }
      await client.query(
        `INSERT INTO eligibility_rule_sets (programme_id, version, rules, reason, created_by)
         VALUES ($1, 1, $2, 'From the template', $3)`,
        [id, JSON.stringify(TEMPLATE_RULES[template]), actor.id],
      );
      await recordAudit(client, {
        producer: PRODUCER,
        actor,
        action: "programme.created",
        target: { type: "programme", id },
        before: null,
        after: { id, name, country, currency, template },
      });
      return { programme, created: true };
    }),
  );
}

/** How closely its people are checked. For those verified from now on. */
export async function changeChecks(
  pool: Pool,
  id: string,
  checks: { backCheckPercent: number; minNameScore: number; version: number },
  actor: Actor,
): Promise<Programme> {
  return withTransaction(pool, async (client) => {
    const before = await programmeById(client, id);
    const { rowCount } = await client.query(
      `UPDATE programmes SET back_check_percent = $3, min_name_score = $4, version = version + 1
        WHERE id = $1 AND version = $2`,
      [id, checks.version, checks.backCheckPercent, checks.minNameScore],
    );
    if (rowCount !== 1) throw new HttpProblem(409, "version_conflict");
    const after = await programmeById(client, id);
    await recordAudit(client, {
      producer: PRODUCER,
      actor,
      action: "programme.checks_changed",
      target: { type: "programme", id },
      targetVersion: after.version,
      before,
      after,
    });
    return after;
  });
}

/** People hear of it now: the census that counts is the one made before this. */
export async function announce(
  pool: Pool,
  id: string,
  version: number,
  actor: Actor,
): Promise<Programme> {
  return withTransaction(pool, async (client) => {
    const before = await programmeById(client, id);
    const { rowCount } = await client.query(
      `UPDATE programmes SET announced_at = now(), version = version + 1
        WHERE id = $1 AND version = $2 AND announced_at IS NULL`,
      [id, version],
    );
    if (rowCount !== 1) {
      const now = await programmeById(client, id);
      throw new HttpProblem(
        409,
        now.announcedAt === null ? "version_conflict" : "already_announced",
      );
    }
    const after = await programmeById(client, id);
    await recordAudit(client, {
      producer: PRODUCER,
      actor,
      action: "programme.announced",
      target: { type: "programme", id },
      targetVersion: after.version,
      before,
      after,
    });
    return after;
  });
}

/**
 * Opens the ledger accounts of every programme that still lacks them. The
 * ledger may be down when a programme is made, so this is tried until it works.
 */
export async function openAccounts(pool: Pool, ledger: Ledger, logger: Logger): Promise<void> {
  const { rows } = await pool.query<{ id: string; country: PayoutCountry }>(
    "SELECT id, country FROM programmes WHERE accounts_opened_at IS NULL ORDER BY created_at",
  );
  for (const { id, country } of rows) {
    try {
      await ledger.openProgramme(id, country);
      await pool.query(
        `UPDATE programmes SET accounts_opened_at = now()
          WHERE id = $1 AND accounts_opened_at IS NULL`,
        [id],
      );
    } catch (error) {
      logger.warn({ err: error, programme_id: id }, "no ledger accounts yet; will try again");
    }
  }
}

interface CycleRow {
  id: string;
  programme_id: string;
  country: PayoutCountry;
  name: string;
  amount: string;
  currency: Programme["currency"];
  pay_on: string;
}
const toCycle = (row: CycleRow): Cycle => ({
  id: row.id,
  programmeId: row.programme_id,
  country: row.country,
  name: row.name,
  amount: fromMinor(row.amount, row.currency),
  payOn: row.pay_on,
});
const CYCLE = `SELECT c.id, c.programme_id, p.country, c.name, c.amount::text, c.currency,
    c.pay_on::text
  FROM programme_cycles c JOIN programmes p ON p.id = c.programme_id`;

export async function cycles(db: Queryable, programmeId: string): Promise<Cycle[]> {
  const { rows } = await db.query<CycleRow>(
    `${CYCLE} WHERE c.programme_id = $1 ORDER BY c.pay_on, c.id`,
    [programmeId],
  );
  return rows.map(toCycle);
}

export async function cycleById(db: Queryable, id: string): Promise<Cycle> {
  const { rows } = await db.query<CycleRow>(`${CYCLE} WHERE c.id = $1`, [id]);
  if (rows[0] === undefined) throw new HttpProblem(404, "cycle_not_found");
  return toCycle(rows[0]);
}

export type NewCycle = Omit<Cycle, "country">;

/** Safe to repeat with one id: `created` is false the second time. */
export async function createCycle(
  pool: Pool,
  { id, programmeId, name, amount, payOn }: NewCycle,
  actor: Actor,
): Promise<{ cycle: Cycle; created: boolean }> {
  return unlessTaken(
    withTransaction(pool, async (client) => {
      const programme = await programmeById(client, programmeId);
      if (amount.currency !== programme.currency) {
        throw new HttpProblem(422, "wrong_currency", `This programme pays ${programme.currency}.`);
      }
      // Mobile money pays no cents (§5.1).
      if (amount.amount % minorUnitScale(amount.currency) !== 0n) {
        throw new HttpProblem(422, "not_a_whole_amount", "Payments are in whole units.");
      }
      const minor = toMinorString(amount);
      const { rowCount } = await client.query(
        `INSERT INTO programme_cycles (id, programme_id, name, amount, currency, pay_on)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
        [id, programmeId, name, minor, amount.currency, payOn],
      );
      const cycle = await cycleById(client, id);
      if (rowCount === 0) {
        const same =
          cycle.programmeId === programmeId &&
          cycle.name === name &&
          cycle.payOn === payOn &&
          toMinorString(cycle.amount) === minor;
        if (!same) throw new HttpProblem(409, "cycle_conflict", "This id is another cycle's.");
        return { cycle, created: false };
      }
      await recordAudit(client, {
        producer: PRODUCER,
        actor,
        action: "programme_cycle.created",
        target: { type: "programme_cycle", id },
        before: null,
        after: {
          id,
          programme_id: programmeId,
          name,
          amount_minor: minor,
          currency: amount.currency,
          pay_on: payOn,
        },
      });
      return { cycle, created: true };
    }),
  );
}
