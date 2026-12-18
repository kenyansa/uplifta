// Puts the demo's beneficiaries straight into the database, already approved.
// The service has no way to do that, on purpose: there, approval takes an
// enroller, a verifier and an independent agent (§9). This
// folder is not part of the service's build.
import { generateKeyPairSync } from "node:crypto";
import { recordAudit } from "@uplifta/audit-client";
import type { PayoutCountry } from "@uplifta/contracts";
import { withTransaction, type Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import type { Ledger } from "../src/ledger.ts";
import { createCycle, createProgramme, openAccounts, type Actor } from "../src/programmes.ts";
import type { Vault } from "../src/vault.ts";
import { DEMO, seedId, type Person, type SeededProgramme } from "./people.ts";

const ACTOR: Actor = { type: "system", id: "seed:demo" };

export interface SeedDependencies {
  pool: Pool;
  vault: Vault;
  ledger: Ledger;
  logger: Logger;
  /** Makes somebody known to the mock ID registers, with their phone in their name. */
  keepPerson: (person: Person, country: PayoutCountry) => Promise<void>;
}

/** Safe to run again: what is there already stays as it is. Returns how many people were added. */
export async function seedRegistry(
  { pool, vault, ledger, logger, keepPerson }: SeedDependencies,
  demo: readonly SeededProgramme[] = DEMO,
): Promise<number> {
  let added = 0;
  for (const { programme, cycle, people } of demo) {
    await createProgramme(pool, programme, ACTOR);
    await createCycle(pool, cycle, ACTOR);
    for (const agent of new Set(people.map(({ agentId }) => agentId))) {
      await addAgent(pool, agent, programme.country);
    }
    for (const person of people) {
      await keepPerson(person, programme.country);
      if (await addPerson(pool, vault, programme, person)) added++;
    }
  }
  await openAccounts(pool, ledger, logger);
  return added;
}

/** Nobody has the private half of its key, so it cannot register anybody. */
async function addAgent(pool: Pool, id: string, country: string): Promise<void> {
  const { publicKey } = generateKeyPairSync("ed25519");
  await pool.query(
    `INSERT INTO agents (id, country, public_key, status, proposed_by, approved_by)
     VALUES ($1, $2, $3, 'approved', 'seed:demo:1', 'seed:demo:2') ON CONFLICT DO NOTHING`,
    [id, country, publicKey.export({ format: "der", type: "spki" }).toString("base64")],
  );
}

async function addPerson(
  pool: Pool,
  vault: Vault,
  { id: programmeId, country }: SeededProgramme["programme"],
  person: Person,
): Promise<boolean> {
  const known = await pool.query("SELECT FROM beneficiaries WHERE id = $1", [person.id]);
  if (known.rowCount !== 0) return false;
  const [name, nationalId, dateOfBirth, phone] = await vault.tokenise(person.id, country, [
    { kind: "full_name", value: person.fullName },
    { kind: "national_id", value: person.nationalId },
    { kind: "date_of_birth", value: person.dateOfBirth },
    { kind: "phone", value: person.phone },
  ]);
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO beneficiaries (id, programme_id, country, status, language,
         full_name_token, national_id_token, date_of_birth_token, duplicates_checked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())`,
      [
        person.id,
        programmeId,
        country,
        person.status,
        person.language,
        name,
        nationalId,
        dateOfBirth,
      ],
    );
    const instrumentId = seedId(`instrument:${person.id}`);
    await client.query(
      `INSERT INTO payout_instruments
         (id, beneficiary_id, country, rail, number_token, agent_id, sharing_checked_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())`,
      [instrumentId, person.id, country, person.rail, phone, person.agentId],
    );
    await recordAudit(client, {
      producer: "registry-svc",
      actor: ACTOR,
      action: "beneficiary.created",
      target: { type: "beneficiary", id: person.id },
      before: null,
      after: { id: person.id, programme_id: programmeId, status: person.status },
    });
    await recordAudit(client, {
      producer: "registry-svc",
      actor: ACTOR,
      action: "payout_instrument.registered",
      target: { type: "payout_instrument", id: instrumentId },
      before: null,
      after: {
        id: instrumentId,
        beneficiary_id: person.id,
        rail: person.rail,
        number_token: phone,
        agent_id: person.agentId,
      },
    });
  });
  return true;
}
