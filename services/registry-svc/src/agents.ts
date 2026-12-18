// Independent agents, and the payout numbers they register (§9.2 KYB-3). No
// member of staff can do it: it takes an agent's signature, and no one person
// can make an agent.
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { canonicalJson, recordAudit } from "@uplifta/audit-client";
import { RAILS, type PayoutCountry, type Rail } from "@uplifta/contracts";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { HttpProblem } from "@uplifta/service";
import type { Logger } from "@uplifta/logger";
import { checkNumber, tryNow } from "./duplicates.ts";
import type { AccountNames, SimSwaps } from "./checks.ts";
import { beneficiaryById, requireVersion, setAside, type Beneficiary } from "./lifecycle.ts";
import { programmeById, type Actor } from "./programmes.ts";
import type { Vault } from "./vault.ts";

export interface Agent {
  id: string;
  country: PayoutCountry;
  publicKey: string;
  status: "proposed" | "approved" | "suspended";
  proposedBy: string;
  approvedBy: string | null;
  version: number;
}
const AGENT = `id, country, public_key AS "publicKey", status, proposed_by AS "proposedBy",
  approved_by AS "approvedBy", version`;

const keyFrom = (base64: string): KeyObject =>
  createPublicKey({ key: Buffer.from(base64, "base64"), format: "der", type: "spki" });

/** An Ed25519 public key, as base64 of its DER form. */
export function isAgentKey(base64: string): boolean {
  try {
    return (
      keyFrom(base64).asymmetricKeyType === "ed25519" &&
      Buffer.from(base64, "base64").toString("base64") === base64
    );
  } catch {
    return false;
  }
}

export async function agents(db: Queryable): Promise<Agent[]> {
  const { rows } = await db.query<Agent>(`SELECT ${AGENT} FROM agents ORDER BY id`);
  return rows;
}
async function findAgent(db: Queryable, id: string): Promise<Agent | undefined> {
  const { rows } = await db.query<Agent>(`SELECT ${AGENT} FROM agents WHERE id = $1`, [id]);
  return rows[0];
}
export async function agentById(db: Queryable, id: string): Promise<Agent> {
  const found = await findAgent(db, id);
  if (found === undefined) throw new HttpProblem(404, "agent_not_found");
  return found;
}

const audit = (
  client: Queryable,
  action: string,
  before: Agent | null,
  after: Agent,
  by: string,
  reason?: string,
) =>
  recordAudit(client, {
    producer: "registry-svc",
    actor: { type: "user", id: by },
    action,
    target: { type: "agent", id: after.id },
    targetVersion: after.version,
    before,
    after,
    ...(reason === undefined ? {} : { reason }),
  });

/** Safe to repeat. It can do nothing until somebody else approves it. */
export async function proposeAgent(
  pool: Pool,
  { id, country, publicKey }: Pick<Agent, "id" | "country" | "publicKey">,
  by: string,
): Promise<{ agent: Agent; created: boolean }> {
  return withTransaction(pool, async (client) => {
    const { rowCount } = await client.query(
      `INSERT INTO agents (id, country, public_key, proposed_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING`,
      [id, country, publicKey, by],
    );
    const agent = await findAgent(client, id);
    if (agent?.publicKey !== publicKey || agent.country !== country) {
      throw new HttpProblem(409, "agent_conflict", "This id or key is another agent's.");
    }
    if (rowCount !== 0) await audit(client, "agent.proposed", null, agent, by);
    return { agent, created: rowCount !== 0 };
  });
}

/** A suspended agent stays so: its key may be in other hands. It comes back with a new one. */
export async function decideAgent(
  pool: Pool,
  id: string,
  { to, version, reason }: { to: "approved" | "suspended"; version: number; reason: string },
  by: string,
): Promise<Agent> {
  return withTransaction(pool, async (client) => {
    const before = await agentById(client, id);
    requireVersion(before, version);
    if (to === "approved" && before.proposedBy === by) {
      throw new HttpProblem(403, "separation_of_duties", "Whoever proposed it cannot approve it.");
    }
    const { rowCount } = await client.query(
      `UPDATE agents SET status = $2, version = version + 1,
              approved_by = CASE WHEN $2 = 'approved' THEN $3 ELSE approved_by END
        WHERE id = $1 AND version = $4
          AND status = ANY (CASE WHEN $2 = 'approved' THEN ARRAY['proposed']
                                 ELSE ARRAY['proposed', 'approved'] END)`,
      [id, to, by, version],
    );
    if (rowCount !== 1) {
      throw new HttpProblem(409, "wrong_status", `The agent is ${before.status}.`);
    }
    const after = await agentById(client, id);
    await audit(client, `agent.${to}`, before, after, by, reason);
    return after;
  });
}

/** What an agent sends, and signs. */
export interface Registration {
  registration_id: string;
  agent_id: string;
  registration_code: string;
  rail: Rail;
  /** The phone or account number. It goes to the vault and nowhere else. */
  number: string;
  bank_code?: string | undefined;
}

/** The text an agent signs: the purpose, then the request with its keys in order. */
export const signedText = (registration: Registration): string =>
  `uplifta:payout-number:v1\n${canonicalJson(registration)}`;

export type NameCheck = "match" | "mismatch" | "no_account" | "not_supported" | "unavailable";

export interface Instrument {
  id: string;
  beneficiaryId: string;
  rail: Rail;
  numberToken: string;
  bankCode: string | null;
  agentId: string;
  active: boolean;
  /** Whose it is, by the rail. Null: older than this check. */
  nameCheck: NameCheck | null;
  nameScore: number | null;
  createdAt: Date;
}
const INSTRUMENT = `id, beneficiary_id AS "beneficiaryId", rail, number_token AS "numberToken",
  bank_code AS "bankCode", agent_id AS "agentId", active, name_check AS "nameCheck",
  name_score AS "nameScore", created_at AS "createdAt"`;

export async function activeInstrument(
  db: Queryable,
  beneficiaryId: string,
): Promise<Instrument | undefined> {
  const { rows } = await db.query<Instrument>(
    `SELECT ${INSTRUMENT} FROM payout_instruments WHERE beneficiary_id = $1 AND active`,
    [beneficiaryId],
  );
  return rows[0];
}

/**
 * One answer for every way it can be wrong, so that nobody can try out agent ids.
 * Not 401: the gateway takes that for a fault between our own services.
 */
async function requireAgent(
  db: Queryable,
  registration: Registration,
  signature: string,
): Promise<Agent> {
  const agent = await findAgent(db, registration.agent_id);
  const good =
    agent?.status === "approved" &&
    verify(
      null,
      Buffer.from(signedText(registration)),
      keyFrom(agent.publicKey),
      Buffer.from(signature, "base64"),
    );
  if (!good) throw new HttpProblem(403, "agent_refused");
  return agent;
}

export interface Registering {
  pool: Pool;
  vault: Vault;
  accountNames: AccountNames;
  simSwaps: SimSwaps;
  logger: Logger;
}

/** Asks the rail whose number it is, and the vault whether that is them (EGR-5). */
async function checkName(
  { pool, vault, accountNames }: Registering,
  person: Beneficiary,
  account: { rail: Rail; number: string; bankCode: string | null },
): Promise<{ nameCheck: NameCheck; nameScore: number | null }> {
  // Without an answer nobody is verified, and the agent can send it again.
  const told = await accountNames.find(account).catch(() => undefined);
  if (told === undefined) return { nameCheck: "unavailable", nameScore: null };
  if (told.account !== "found") {
    return {
      nameCheck: told.account === "not_found" ? "no_account" : "not_supported",
      nameScore: null,
    };
  }
  const { minNameScore } = await programmeById(pool, person.programmeId);
  const nameScore = await vault.compare(person.nameToken, told.name);
  return { nameCheck: nameScore >= minNameScore ? "match" : "mismatch", nameScore };
}
const DOUBTS: Partial<Record<NameCheck, string>> = {
  mismatch: "wallet_name_mismatch",
  no_account: "no_such_account",
};

/**
 * Registers where somebody is paid. The first number is simply theirs. A new one
 * for somebody verified stops their payments until it was looked at (EGR-4), and
 * risk-svc holds back payments to it for some days more.
 */
export async function registerNumber(
  stores: Registering,
  registration: Registration,
  signature: string,
): Promise<{ instrument: Instrument; beneficiary: Beneficiary; created: boolean }> {
  const { pool, vault, logger } = stores;
  const agent = await requireAgent(pool, registration, signature);
  const { registration_id: id, rail, number, bank_code: bankCode = null } = registration;
  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM beneficiaries WHERE registration_code = $1 AND country = $2",
    [registration.registration_code, agent.country],
  );
  const [found] = rows;
  if (found === undefined) throw new HttpProblem(404, "registration_code_not_found");
  if (RAILS[rail].country !== agent.country) throw new HttpProblem(422, "wrong_rail");
  // The same id with another number is refused by the vault.
  const [numberToken] = await vault.tokenise(id, agent.country, [
    { kind: RAILS[rail].pays, value: number },
  ]);
  const { nameCheck, nameScore } = await checkName(stores, await beneficiaryById(pool, found.id), {
    rail,
    number,
    bankCode,
  });
  // A signal and no more (§9.4): nobody waits for a carrier that does not answer.
  const simSwappedAt =
    RAILS[rail].pays !== "phone"
      ? null
      : await stores.simSwaps.find(rail, number).catch((error: unknown) => {
          logger.warn({ err: error, rail }, "the carrier did not say when the SIM was changed");
          return null;
        });
  const doubt = DOUBTS[nameCheck];
  const actor: Actor = { type: "system", id: `agent:${agent.id}` };
  const hold = (client: Queryable, person: Beneficiary, name: string) =>
    setAside(
      client,
      person,
      "on_hold",
      { name, subject: id },
      {
        actor,
        action:
          name === "number_changed" ? "beneficiary.number_changed" : "beneficiary.held_by_check",
      },
    );
  const done = await withTransaction(pool, async (client) => {
    const person = await beneficiaryById(client, found.id, true);
    // Suspended a moment ago counts too.
    const { rows: still } = await client.query(
      "SELECT FROM agents WHERE id = $1 AND status = 'approved' FOR SHARE",
      [agent.id],
    );
    if (still.length === 0) throw new HttpProblem(403, "agent_refused");
    const { rows: known } = await client.query<Instrument>(
      `SELECT ${INSTRUMENT} FROM payout_instruments WHERE id = $1`,
      [id],
    );
    const [before] = known;
    if (before !== undefined) {
      const same =
        before.beneficiaryId === person.id &&
        before.rail === rail &&
        before.bankCode === bankCode &&
        before.agentId === agent.id;
      if (!same) throw new HttpProblem(409, "id_conflict");
      // The rail did not answer the first time.
      if (!before.active || before.nameCheck !== "unavailable" || nameCheck === "unavailable") {
        return { instrument: before, beneficiary: person, created: false };
      }
      await client.query(
        `UPDATE payout_instruments SET name_check = $2, name_score = $3 WHERE id = $1`,
        [id, nameCheck, nameScore],
      );
      const instrument = { ...before, nameCheck, nameScore };
      await recordAudit(client, {
        producer: "registry-svc",
        actor,
        action: "payout_instrument.name_checked",
        target: { type: "payout_instrument", id },
        before,
        after: instrument,
      });
      const beneficiary = doubt === undefined ? person : await hold(client, person, doubt);
      return { instrument, beneficiary, created: false };
    }
    if (["rejected", "withdrawn", "graduated"].includes(person.status)) {
      throw new HttpProblem(409, "wrong_status", `They are ${person.status}.`);
    }
    const old = await activeInstrument(client, person.id);
    if (old !== undefined) {
      await client.query("UPDATE payout_instruments SET active = false WHERE id = $1", [old.id]);
    }
    await client.query(
      `INSERT INTO payout_instruments
         (id, beneficiary_id, country, rail, number_token, bank_code, agent_id, name_check,
          name_score, sim_swapped_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        id,
        person.id,
        agent.country,
        rail,
        numberToken,
        bankCode,
        agent.id,
        nameCheck,
        nameScore,
        simSwappedAt,
      ],
    );
    const instrument = await activeInstrument(client, person.id);
    if (instrument === undefined) throw new Error("a payout number disappeared");
    await recordAudit(client, {
      producer: "registry-svc",
      actor,
      action: "payout_instrument.registered",
      target: { type: "payout_instrument", id },
      before: old ?? null,
      after: instrument,
    });
    const checked = (person.heldFrom ?? person.status) !== "enrolled";
    let beneficiary = person;
    if (checked) beneficiary = await hold(client, beneficiary, "number_changed");
    if (doubt !== undefined) beneficiary = await hold(client, beneficiary, doubt);
    return { instrument, beneficiary, created: true };
  });
  await tryNow(checkNumber(stores, id), logger);
  return { ...done, beneficiary: await beneficiaryById(pool, found.id) };
}
