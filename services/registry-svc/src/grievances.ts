// Grievances (§9.2 KYB-7, ADR-0013). notify-svc files them from USSD and SMS;
// staff take and resolve them. A grievance about a payment holds the
// beneficiary's payouts until it is resolved (D42), and one about staff is for
// integrity officers alone (D41).
import { createHash, randomInt } from "node:crypto";
import { prepareAudit } from "@uplifta/audit-client";
import {
  GrievanceChangedV1,
  createEvent,
  uuidV7,
  type PayoutCountry,
  type grievanceKind,
} from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { eventTraceId } from "@uplifta/logger";
import { enqueueAll, prepare } from "@uplifta/outbox";
import { HttpProblem } from "@uplifta/service";
import type { z } from "zod";
import {
  GRIEVANCE_HOLD,
  announceChange,
  beneficiaryById,
  isAside,
  move,
  openReasons,
  setAside,
  type Beneficiary,
} from "./lifecycle.ts";
import type { Actor } from "./programmes.ts";
import type { Vault } from "./vault.ts";

export type GrievanceKind = z.infer<typeof grievanceKind>;
export type Channel = "ussd" | "sms";

/** These hold payouts as soon as they are filed (D42). */
export const HOLDING_KINDS: readonly GrievanceKind[] = [
  "not_received",
  "wrong_person",
  "money_taken",
];
export const MISCONDUCT: GrievanceKind = "staff_misconduct";
/** The reason a grievance puts on somebody, with the grievance's id as subject. */
const GRIEVANCE = GRIEVANCE_HOLD;
/** Only those who may be paid soon are held: payouts are for them. */
const PAYABLE = new Set(["approved", "active"]);

/** Countries by their calling code. */
const CALLING_CODES: Record<string, PayoutCountry> = {
  "254": "KE",
  "256": "UG",
  "255": "TZ",
  "265": "MW",
  "267": "BW",
};
/** Where a phone number is from, or undefined if it is from none of ours. */
export function countryOfPhone(phone: string): PayoutCountry | undefined {
  const digits = phone.replace(/[\s().-]/g, "").replace(/^(?:\+|00)/, "");
  return CALLING_CODES[digits.slice(0, 3)];
}

export interface Caller {
  country: PayoutCountry;
  /** Undefined: nobody's we know, or more than one's (then nobody is told anything). */
  beneficiary: Beneficiary | undefined;
}

/** Whose number this is: its payout number, by the vault's blind index. Nothing is kept. */
export async function findCaller(db: Queryable, vault: Vault, phone: string): Promise<Caller> {
  const country = countryOfPhone(phone);
  if (country === undefined) {
    throw new HttpProblem(422, "not_our_country", "We have no programme where this number is.");
  }
  let tokens: string[];
  try {
    tokens = await vault.lookUp("phone", country, phone);
  } catch (error) {
    // The vault refuses what is no phone of the country: nobody's, then.
    if (error instanceof HttpProblem && error.status === 400) {
      return { country, beneficiary: undefined };
    }
    throw error;
  }
  if (tokens.length === 0) return { country, beneficiary: undefined };
  const { rows } = await db.query<{ id: string }>(
    `SELECT DISTINCT beneficiary_id AS id FROM payout_instruments
      WHERE active AND country = $1 AND number_token = ANY ($2)`,
    [country, tokens],
  );
  const [only] = rows;
  if (only === undefined || rows.length > 1) return { country, beneficiary: undefined };
  return { country, beneficiary: await beneficiaryById(db, only.id) };
}

export interface Grievance {
  id: string;
  number: string;
  channel: Channel;
  sourceId: string;
  country: PayoutCountry;
  kind: GrievanceKind;
  beneficiaryId: string | null;
  wordsToken: string | null;
  status: "open" | "taken" | "resolved";
  holding: boolean;
  owner: string | null;
  resolution: string | null;
  resolvedBy: string | null;
  resolvedAt: Date | null;
  version: number;
  filedAt: Date;
}
const GRIEVANCE_ROW = `SELECT id, number, channel, source_id AS "sourceId", country, kind,
    beneficiary_id AS "beneficiaryId", words_token AS "wordsToken", status, holding, owner,
    resolution, resolved_by AS "resolvedBy", resolved_at AS "resolvedAt", version,
    filed_at AS "filedAt"
  FROM grievances`;

export async function grievanceById(db: Queryable, id: string, lock = false): Promise<Grievance> {
  const { rows } = await db.query<Grievance>(
    `${GRIEVANCE_ROW} WHERE id = $1${lock ? " FOR UPDATE" : ""}`,
    [id],
  );
  const [found] = rows;
  if (found === undefined) throw new HttpProblem(404, "grievance_not_found");
  return found;
}

export interface Filter {
  /** Which kinds the caller may see at all. */
  kinds: readonly GrievanceKind[];
  countries: readonly string[] | "all";
  status?: "open" | "taken" | "resolved" | undefined;
  beneficiaryId?: string | undefined;
}
/** Newest first, at most 200. */
export async function listGrievances(db: Queryable, filter: Filter): Promise<Grievance[]> {
  const { rows } = await db.query<Grievance>(
    `${GRIEVANCE_ROW}
      WHERE kind = ANY ($1) AND ($2::text[] IS NULL OR country = ANY ($2))
        AND ($3::text IS NULL OR status = $3) AND ($4::uuid IS NULL OR beneficiary_id = $4)
      ORDER BY filed_at DESC, id DESC LIMIT 200`,
    [
      filter.kinds,
      filter.countries === "all" ? null : filter.countries,
      filter.status ?? null,
      filter.beneficiaryId ?? null,
    ],
  );
  return rows;
}

/** A–Z and 2–9 without the ones that are read wrongly: I, O, 0 and 1. */
const LETTERS = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const newNumber = () =>
  `G${Array.from({ length: 6 }, () => LETTERS[randomInt(LETTERS.length)] ?? "A").join("")}`;

/** The same id for the same session or message, so the vault gives the same token. */
function requestIdOf(channel: Channel, sourceId: string): string {
  const hex = createHash("sha256").update(`grievance:${channel}:${sourceId}`).digest("hex");
  // Shaped as a UUIDv7, which is what vault-svc takes; its time means nothing.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Tells the others, and the audit trail. Never the words, nor whom an allegation concerns. */
function announce(grievance: Grievance, actor: Actor, action: string, reason?: string) {
  const secret = grievance.kind === MISCONDUCT;
  return [
    prepare(
      GrievanceChangedV1,
      createEvent(GrievanceChangedV1, {
        producer: "registry-svc",
        trace_id: eventTraceId(),
        aggregate_id: grievance.id,
        aggregate_version: grievance.version,
        payload: {
          grievance_id: grievance.id,
          kind: grievance.kind,
          channel: grievance.channel,
          country: grievance.country,
          status: grievance.status,
          beneficiary_id: secret ? null : grievance.beneficiaryId,
          holding: grievance.holding,
        },
      }),
    ),
    prepareAudit({
      producer: "registry-svc",
      actor,
      action,
      target: { type: "grievance", id: grievance.id },
      targetVersion: grievance.version,
      before: null,
      after: {
        number: grievance.number,
        kind: grievance.kind,
        status: grievance.status,
        holding: grievance.holding,
        owner: grievance.owner,
        beneficiary_id: secret ? null : grievance.beneficiaryId,
      },
      ...(reason === undefined ? {} : { reason }),
    }),
  ];
}

/** Puts somebody on hold for a grievance. Payouts already stop for anyone on hold. */
async function holdFor(
  client: Queryable,
  grievance: Grievance,
  actor: Actor,
  reason: string,
): Promise<boolean> {
  if (grievance.beneficiaryId === null) return false;
  const person = await beneficiaryById(client, grievance.beneficiaryId, true);
  if (!isAside(person) && !PAYABLE.has(person.status)) return false;
  await setAside(
    client,
    person,
    "on_hold",
    { name: GRIEVANCE, subject: grievance.id },
    { actor, action: "beneficiary.held_for_grievance", reason },
  );
  return true;
}

export interface Filing {
  channel: Channel;
  sourceId: string;
  phone: string;
  kind: GrievanceKind;
  words: string | null;
}

/** Files a grievance, once for each session or message. */
export async function fileGrievance(
  pool: Pool,
  vault: Vault,
  filing: Filing,
): Promise<{ grievance: Grievance; created: boolean }> {
  const { channel, sourceId, kind } = filing;
  const known = await pool.query<{ id: string }>(
    "SELECT id FROM grievances WHERE channel = $1 AND source_id = $2",
    [channel, sourceId],
  );
  if (known.rows[0] !== undefined) {
    return { grievance: await grievanceById(pool, known.rows[0].id), created: false };
  }
  const caller = await findCaller(pool, vault, filing.phone);
  const [wordsToken] =
    filing.words === null
      ? [null]
      : await vault.tokenise(requestIdOf(channel, sourceId), caller.country, [
          { kind: kind === MISCONDUCT ? "allegation" : "grievance", value: filing.words },
        ]);
  const actor: Actor = { type: "service", id: "notify-svc" };
  return withTransaction(pool, async (client) => {
    const id = uuidV7();
    let inserted = 0;
    for (let tries = 0; inserted === 0; tries++) {
      // A number already given: another one. Some other copy filed it: that one.
      const { rowCount } = await client.query(
        `INSERT INTO grievances (id, number, channel, source_id, country, kind, beneficiary_id,
            words_token)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT DO NOTHING`,
        [
          id,
          newNumber(),
          channel,
          sourceId,
          caller.country,
          kind,
          caller.beneficiary?.id ?? null,
          wordsToken ?? null,
        ],
      );
      inserted = rowCount ?? 0;
      if (inserted === 0) {
        const again = await client.query<{ id: string }>(
          "SELECT id FROM grievances WHERE channel = $1 AND source_id = $2",
          [channel, sourceId],
        );
        if (again.rows[0] !== undefined) {
          return { grievance: await grievanceById(client, again.rows[0].id), created: false };
        }
        if (tries >= 5) throw new Error("no grievance number was free");
      }
    }
    let grievance = await grievanceById(client, id, true);
    if (HOLDING_KINDS.includes(kind)) {
      const reason = `Grievance ${grievance.number}`;
      if (await holdFor(client, grievance, actor, reason)) {
        await client.query("UPDATE grievances SET holding = true WHERE id = $1", [id]);
        grievance = await grievanceById(client, id);
      }
    }
    await enqueueAll(client, announce(grievance, actor, "grievance.filed"));
    return { grievance, created: true };
  });
}

function requireVersion(grievance: Grievance, version: number) {
  if (grievance.version !== version) throw new HttpProblem(409, "version_conflict");
}

async function save(
  client: Queryable,
  before: Grievance,
  changes: string,
  values: unknown[],
): Promise<Grievance> {
  const { rowCount } = await client.query(
    `UPDATE grievances SET ${changes}, version = version + 1
      WHERE id = $1 AND version = $2`,
    [before.id, before.version, ...values],
  );
  if (rowCount !== 1) throw new HttpProblem(409, "version_conflict");
  return grievanceById(client, before.id);
}

/** Whoever takes it owns it. */
export async function takeGrievance(
  pool: Pool,
  id: string,
  version: number,
  by: string,
  allowed: (grievance: Grievance) => void,
): Promise<Grievance> {
  return withTransaction(pool, async (client) => {
    const before = await grievanceById(client, id, true);
    allowed(before);
    requireVersion(before, version);
    if (before.status !== "open") {
      throw new HttpProblem(409, "wrong_status", `It is ${before.status}: not possible now.`);
    }
    const after = await save(client, before, "status = 'taken', owner = $3", [by]);
    await enqueueAll(client, announce(after, { type: "user", id: by }, "grievance.taken"));
    return after;
  });
}

const requireOwner = (grievance: Grievance, by: string) => {
  if (grievance.status !== "taken") {
    throw new HttpProblem(409, "wrong_status", `It is ${grievance.status}: take it first.`);
  }
  if (grievance.owner !== by) {
    throw new HttpProblem(403, "not_owner", "Only whoever took it may do this.");
  }
};

/** Holds the beneficiary's payouts for a grievance that did not hold them by itself. */
export async function holdForGrievance(
  pool: Pool,
  id: string,
  { version, reason }: { version: number; reason: string },
  by: string,
  allowed: (grievance: Grievance) => void,
): Promise<Grievance> {
  return withTransaction(pool, async (client) => {
    const before = await grievanceById(client, id, true);
    allowed(before);
    requireVersion(before, version);
    requireOwner(before, by);
    if (before.holding) throw new HttpProblem(409, "already_holding");
    if (before.beneficiaryId === null) {
      throw new HttpProblem(409, "nobody_to_hold", "It came from a number that is nobody's.");
    }
    const actor: Actor = { type: "user", id: by };
    if (!(await holdFor(client, before, actor, reason))) {
      throw new HttpProblem(409, "not_payable", "They are not to be paid: nothing to hold.");
    }
    const after = await save(client, before, "holding = true", []);
    await enqueueAll(client, announce(after, actor, "grievance.held", reason));
    return after;
  });
}

/**
 * Resolves it, with what was done. A hold it put on goes, and the beneficiary
 * goes back to where they were if nothing else holds them.
 */
export async function resolveGrievance(
  pool: Pool,
  id: string,
  { version, resolution }: { version: number; resolution: string },
  by: string,
  allowed: (grievance: Grievance) => void,
): Promise<Grievance> {
  return withTransaction(pool, async (client) => {
    const before = await grievanceById(client, id, true);
    allowed(before);
    requireVersion(before, version);
    requireOwner(before, by);
    const actor: Actor = { type: "user", id: by };
    if (before.holding && before.beneficiaryId !== null) {
      await release(client, before, actor, resolution);
    }
    const after = await save(
      client,
      before,
      `status = 'resolved', holding = false, resolution = $3, resolved_by = $4,
       resolved_at = now()`,
      [resolution, by],
    );
    await enqueueAll(client, announce(after, actor, "grievance.resolved", resolution));
    return after;
  });
}

async function release(client: Queryable, grievance: Grievance, actor: Actor, reason: string) {
  const person = await beneficiaryById(client, grievance.beneficiaryId ?? "", true);
  await client.query(
    `UPDATE review_reasons SET closed_at = now(), closed_by = $3
      WHERE beneficiary_id = $1 AND reason = '${GRIEVANCE}' AND subject = $2
        AND closed_at IS NULL`,
    [person.id, grievance.id, actor.id],
  );
  const why = { actor, action: "beneficiary.grievance_resolved", reason };
  const left = await openReasons(client, person.id);
  if (isAside(person) && left.length === 0 && person.heldFrom !== null) {
    await move(client, person, { to: person.heldFrom, ...why });
    return;
  }
  // Still held for something else: only one reason fewer.
  const { rowCount } = await client.query(
    "UPDATE beneficiaries SET version = version + 1 WHERE id = $1 AND version = $2",
    [person.id, person.version],
  );
  if (rowCount !== 1) throw new HttpProblem(409, "version_conflict");
  await announceChange(client, person, await beneficiaryById(client, person.id), why);
}
