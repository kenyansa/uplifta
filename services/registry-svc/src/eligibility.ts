// Who a programme is for (§9.2 KYB-6): rules as data, in versions. A decision
// keeps its version and what each rule found, so that it can be explained.
import { recordAudit } from "@uplifta/audit-client";
import { uuidV7 } from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { HttpProblem } from "@uplifta/service";
import { z } from "zod";
import { beneficiaryById, move, type Beneficiary } from "./lifecycle.ts";
import { areaAround, areas } from "./places.ts";
import { programmeById, type Template } from "./programmes.ts";

const named = {
  id: z.string().regex(/^[a-z][a-z0-9_]{2,39}$/, "expected a name such as in_census"),
  /** What staff read when somebody asks why. */
  description: z.string().trim().min(3).max(200),
};
const members = z.number().int().min(0).max(50);
const yesOrNo = z.strictObject({
  ...named,
  fact: z.enum(["in_census", "counted_before_announcement", "in_target_area"]),
  is: z.boolean(),
});
const amount = z
  .strictObject({
    ...named,
    fact: z.literal("household_members"),
    at_least: members.optional(),
    at_most: members.optional(),
  })
  .refine(
    ({ at_least, at_most }) =>
      (at_least !== undefined || at_most !== undefined) && (at_least ?? 0) <= (at_most ?? 50),
    "expected at_least or at_most, in order",
  );
/** All of them have to hold. */
export const ruleSet = z
  .array(z.union([yesOrNo, amount]))
  .min(1)
  .max(20)
  .refine((rules) => new Set(rules.map(({ id }) => id)).size === rules.length, "an id twice");
export type Rule = z.output<typeof ruleSet>[number];

/** Null: not known. */
export interface Facts {
  in_census: boolean;
  counted_before_announcement: boolean;
  in_target_area: boolean;
  household_members: number | null;
}

const rule = (id: string, fact: z.output<typeof yesOrNo>["fact"], description: string): Rule => ({
  id,
  description,
  fact,
  is: true,
});
const IN_AREA = rule("in_target_area", "in_target_area", "Lives in the target area");
/** What a new programme starts with. In an emergency: everybody in the area. */
export const TEMPLATE_RULES: Record<Template, readonly Rule[]> = {
  standard: [
    rule("in_census", "in_census", "Counted in the census"),
    rule(
      "counted_in_time",
      "counted_before_announcement",
      "Counted before the programme was announced",
    ),
    IN_AREA,
  ],
  emergency: [IN_AREA],
};

export interface Result {
  rule: string;
  description: string;
  /** `accepted`: it does not hold, and a person who looked into it let that pass. */
  outcome: "passed" | "failed" | "accepted";
  found: boolean | number | null;
}

/** The reasons for review that a person settles for a rule (KYB-1). */
const SETTLES: Record<keyof Facts, readonly string[]> = {
  in_census: ["not_in_census"],
  counted_before_announcement: ["not_in_census", "counted_after_announcement"],
  in_target_area: ["outside_target_area"],
  household_members: [],
};

/** Says of each rule what was found. `settled` are the reasons a person let pass. */
export function evaluate(
  rules: readonly Rule[],
  facts: Facts,
  settled: ReadonlySet<string>,
): { eligible: boolean; results: Result[] } {
  const results = rules.map((each): Result => {
    const found = facts[each.fact];
    const holds =
      "is" in each
        ? found === each.is
        : typeof found === "number" &&
          found >= (each.at_least ?? 0) &&
          found <= (each.at_most ?? Infinity);
    // Only ever for a rule that asks for it: nobody looked into the opposite.
    const accepted =
      "is" in each && each.is && SETTLES[each.fact].some((reason) => settled.has(reason));
    return {
      rule: each.id,
      description: each.description,
      outcome: holds ? "passed" : accepted ? "accepted" : "failed",
      found,
    };
  });
  return { eligible: results.every(({ outcome }) => outcome !== "failed"), results };
}

async function factsAbout(db: Queryable, person: Beneficiary): Promise<Facts> {
  const { rows } = await db.query<{
    cell: string | null;
    late: boolean | null;
    members: number | null;
  }>(
    `SELECT b.enrolled_cell AS cell, h.after_announcement AS late, h.members
       FROM beneficiaries b LEFT JOIN households h ON h.id = b.household_id WHERE b.id = $1`,
    [person.id],
  );
  const [row] = rows;
  if (row === undefined) throw new Error("a beneficiary disappeared");
  const { template } = await programmeById(db, person.programmeId);
  // An emergency programme without any area is for everybody there.
  const everywhere = template === "emergency" && (await areas(db, person.programmeId)).length === 0;
  return {
    in_census: person.householdId !== null,
    counted_before_announcement: row.late === false,
    // Where nobody knows they live, they are not known to live in the area: a
    // person looks, and the others are decided all the same.
    in_target_area:
      everywhere ||
      (row.cell !== null && (await areaAround(db, person.programmeId, row.cell)) !== null),
    household_members: row.members,
  };
}

export interface RuleSet {
  programmeId: string;
  version: number;
  rules: Rule[];
  reason: string;
  createdBy: string;
  createdAt: Date;
}
/** Every version, the one in use first. */
export async function ruleSets(db: Queryable, programmeId: string): Promise<RuleSet[]> {
  const { rows } = await db.query<RuleSet>(
    `SELECT programme_id AS "programmeId", version, rules, reason, created_by AS "createdBy",
            created_at AS "createdAt"
       FROM eligibility_rule_sets WHERE programme_id = $1 ORDER BY version DESC`,
    [programmeId],
  );
  return rows;
}
async function inUse(db: Queryable, programmeId: string): Promise<RuleSet> {
  const [newest] = await ruleSets(db, programmeId);
  if (newest === undefined) throw new Error("a programme without rules");
  return newest;
}

/** Puts new rules in use, for those decided from now on. `version` is the one they replace. */
export async function changeRules(
  pool: Pool,
  programmeId: string,
  { version, rules, reason }: { version: number; rules: Rule[]; reason: string },
  by: string,
): Promise<RuleSet> {
  return withTransaction(pool, async (client) => {
    const before = await inUse(client, programmeId);
    const { rowCount } = await client.query(
      `INSERT INTO eligibility_rule_sets (programme_id, version, rules, reason, created_by)
       SELECT $1, $2::integer + 1, $3, $4, $5 WHERE $2 = $6 ON CONFLICT DO NOTHING`,
      [programmeId, version, JSON.stringify(rules), reason, by, before.version],
    );
    if (rowCount !== 1) {
      throw new HttpProblem(
        409,
        "version_conflict",
        "Somebody changed this meanwhile: look again.",
      );
    }
    const after = await inUse(client, programmeId);
    await recordAudit(client, {
      producer: "registry-svc",
      actor: { type: "user", id: by },
      action: "programme.rules_changed",
      target: { type: "programme", id: programmeId },
      before: { version: before.version, rules: before.rules },
      after: { version: after.version, rules: after.rules },
      reason,
    });
    return after;
  });
}

export interface Decided {
  ruleSetVersion: number;
  eligible: boolean;
  results: Result[];
  decidedBy: string;
  decidedAt: Date;
}
/** What was decided about somebody, the last first. */
export async function decisionsAbout(db: Queryable, id: string): Promise<Decided[]> {
  const { rows } = await db.query<Decided>(
    `SELECT rule_set_version AS "ruleSetVersion", eligible, results, decided_by AS "decidedBy",
            decided_at AS "decidedAt"
       FROM eligibility_decisions WHERE beneficiary_id = $1 ORDER BY decided_at DESC, id DESC`,
    [id],
  );
  return rows;
}

/** Decides about one person, with the rules in use. Null: they are not `verified` any more. */
async function decideAbout(pool: Pool, id: string, by: string): Promise<boolean | null> {
  return withTransaction(pool, async (client) => {
    const person = await beneficiaryById(client, id, true);
    if (person.status !== "verified") return null;
    const { version, rules } = await inUse(client, person.programmeId);
    const { rows } = await client.query<{ reason: string }>(
      `SELECT DISTINCT reason FROM review_reasons
        WHERE beneficiary_id = $1 AND closed_at IS NOT NULL`,
      [id],
    );
    const settled = new Set(rows.map(({ reason }) => reason));
    const { eligible, results } = evaluate(rules, await factsAbout(client, person), settled);
    const [last] = await decisionsAbout(client, id);
    const same =
      last?.ruleSetVersion === version &&
      results.every((each, n) => each.outcome === last.results[n]?.outcome);
    // Asked again, and nothing is different: no second entry.
    if (same && !eligible) return false;
    await client.query(
      `INSERT INTO eligibility_decisions
         (id, beneficiary_id, programme_id, rule_set_version, eligible, results, decided_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [uuidV7(), id, person.programmeId, version, eligible, JSON.stringify(results), by],
    );
    const actor = { type: "user", id: by } as const;
    const reason = `Rules version ${String(version)}`;
    if (eligible) {
      await move(client, person, { to: "eligible", actor, action: "beneficiary.eligible", reason });
    } else {
      await recordAudit(client, {
        producer: "registry-svc",
        actor,
        action: "beneficiary.not_eligible",
        target: { type: "beneficiary", id },
        targetVersion: person.version,
        before: null,
        after: { rule_set_version: version, results },
        reason,
      });
    }
    return eligible;
  });
}

/**
 * Decides about a page of those who are verified. Who does not fit stays
 * verified, and is looked at again the next time: rules change, and people
 * settle doubts. Safe to repeat.
 */
export async function decideEligibility(
  pool: Pool,
  programmeId: string,
  { after, limit }: { after: string | undefined; limit: number },
  by: string,
): Promise<{ eligible: number; notEligible: number; next: string | null }> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM beneficiaries
      WHERE programme_id = $1 AND status = 'verified' AND ($2::uuid IS NULL OR id > $2)
      ORDER BY id LIMIT $3`,
    [programmeId, after ?? null, limit + 1],
  );
  const page = rows.slice(0, limit);
  const decided = [];
  for (const { id } of page) decided.push(await decideAbout(pool, id, by));
  return {
    eligible: decided.filter((each) => each === true).length,
    notEligible: decided.filter((each) => each === false).length,
    next: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
}
