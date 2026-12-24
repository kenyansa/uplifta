// Puts the demo's beneficiaries straight into the database, already approved.
// The service has no way to do that, on purpose: there, approval takes an
// enroller, a verifier and an independent agent (§9). This
// folder is not part of the service's build.
import { createHash, generateKeyPairSync } from "node:crypto";
import { recordAudit } from "@uplifta/audit-client";
import type { PayoutCountry } from "@uplifta/contracts";
import { withTransaction, type Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { checkNumber } from "../src/duplicates.ts";
import { enroll } from "../src/enrollment.ts";
import type { Ledger } from "../src/ledger.ts";
import { addArea, countHousehold } from "../src/places.ts";
import { createCycle, createProgramme, openAccounts, type Actor } from "../src/programmes.ts";
import type { Vault } from "../src/vault.ts";
import { DEMO, seedId, type Person, type SeededProgramme } from "./people.ts";
import { VILLAGES, type Household, type Village } from "./villages.ts";

const ACTOR: Actor = { type: "system", id: "seed:demo" };

export interface SeedDependencies {
  pool: Pool;
  vault: Vault;
  ledger: Ledger;
  logger: Logger;
  /** Makes somebody known to the mock ID registers, with their phone in their name. */
  keepPerson: (person: Registered, country: PayoutCountry) => Promise<void>;
}
export type Registered = Pick<Person, "fullName" | "nationalId" | "dateOfBirth" | "phone">;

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
    await forEach(people, async (person) => {
      await keepPerson(person, programme.country);
      if (await addPerson(pool, vault, programme, person)) added++;
    });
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

/** So many at once: the vault and the database keep up with that. */
const AT_ONCE = 8;
/** So many households' names and places are given to the vault in one call. */
const TOKENISED_AT_ONCE = 10;

/** After a failure nothing new is begun, and what was begun is waited for. */
async function forEach<T>(all: readonly T[], work: (one: T) => Promise<void>): Promise<void> {
  const left = all.values();
  const errors: unknown[] = [];
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (const one of left) {
        await work(one).catch((error: unknown) => errors.push(error));
        if (errors.length > 0) return;
      }
    }),
  );
  if (errors.length > 0) throw errors[0];
}

/**
 * The census, and those of it who were enrolled, through the service's own
 * code: so the duplicates and the insider are found, and not put there. Needs
 * the programmes of `seedRegistry`. Safe to run again, also after it was cut
 * short. Returns how many households were added.
 */
export async function seedVillages(
  stores: Omit<SeedDependencies, "ledger">,
  villages: readonly Village[] = VILLAGES,
): Promise<number> {
  let added = 0;
  for (const village of villages) {
    const { area, country, households, planted } = village;
    await addArea(stores.pool, area, ACTOR);
    const agents = [...households, ...planted].flatMap(({ enrollment }) =>
      enrollment === null ? [] : [enrollment.agentId],
    );
    for (const agent of new Set(agents)) await addAgent(stores.pool, agent, country);
    const add = async (household: Household, tokens?: string[]) => {
      if (await addHousehold(stores, village, household, tokens)) added++;
    };
    const batches = Array.from(
      { length: Math.ceil(households.length / TOKENISED_AT_ONCE) },
      (_, n) => households.slice(n * TOKENISED_AT_ONCE, (n + 1) * TOKENISED_AT_ONCE),
    );
    const tokens = new Map<string, string[]>();
    await forEach([...batches.entries()], async ([n, batch]) => {
      for (const [id, theirs] of await censusTokens(stores, village, n, batch)) {
        tokens.set(id, theirs);
      }
    });
    await forEach(households, (household) => add(household, tokens.get(household.id)));
    // One after the other: each has to see those before.
    for (const household of planted) await add(household);
  }
  return added;
}

/**
 * Tokens for the place and name of each of these who is not counted yet. One
 * call for each household, as the service makes, takes most of the seed's time.
 */
async function censusTokens(
  { pool, vault }: Omit<SeedDependencies, "ledger">,
  { country }: Village,
  n: number,
  batch: readonly Household[],
): Promise<Map<string, string[]>> {
  const { rowCount } = await pool.query("SELECT FROM beneficiaries WHERE id = ANY($1::uuid[])", [
    batch.map(({ id }) => id),
  ]);
  if (rowCount === batch.length) return new Map();
  const tokens = await vault.tokenise(
    // Always the same households under the same id, so that a repeat gets the same tokens.
    seedId(`census-tokens:${country}:${String(n)}`),
    country,
    batch.flatMap(({ place, fullName }) => [
      { kind: "gps", value: place } as const,
      { kind: "full_name", value: fullName } as const,
    ]),
  );
  return new Map(batch.map(({ id }, at) => [id, tokens.slice(2 * at, 2 * at + 2)]));
}

async function addHousehold(
  stores: Omit<SeedDependencies, "ledger">,
  { programmeId, country, language }: Village,
  { id, fullName, place, members, officer, enrollment }: Household,
  tokens: string[] | undefined,
): Promise<boolean> {
  const { pool, vault } = stores;
  const { rows } = await pool.query<{ enrolled: boolean; paid: boolean }>(
    `SELECT enrolled_at IS NOT NULL AS enrolled,
            EXISTS (SELECT FROM payout_instruments WHERE beneficiary_id = b.id) AS paid
       FROM beneficiaries b WHERE id = $1`,
    [id],
  );
  const [known] = rows;
  if (known === undefined) {
    await countHousehold(
      {
        pool,
        vault: tokens === undefined ? vault : { ...vault, tokenise: () => Promise.resolve(tokens) },
      },
      {
        id: seedId(`census:${id}`),
        programmeId,
        beneficiaryId: id,
        fullName,
        language,
        place,
        members,
        consent: {
          language,
          method: "signature",
          statement: "field-consent-1",
          evidenceSha256: createHash("sha256").update(`consent:${id}`).digest("hex"),
          givenAt: new Date(),
        },
      },
      officer,
    );
  }
  if (enrollment === null) return known === undefined;
  const { nationalId, dateOfBirth, phone, registered } = enrollment;
  if (known?.enrolled !== true) {
    if (registered) await stores.keepPerson({ fullName, nationalId, dateOfBirth, phone }, country);
    const recordedAt = new Date(Date.now() - 24 * 3_600_000);
    recordedAt.setUTCHours(enrollment.hour, 0, 0, 0);
    await enroll(
      stores,
      {
        id: seedId(`enrollment:${id}`),
        programmeId,
        beneficiaryId: id,
        fullName,
        nationalId,
        dateOfBirth,
        place,
        language,
        consent: undefined,
        recordedAt,
      },
      officer,
    );
  }
  if (known?.paid !== true) await addNumber(stores, country, id, enrollment);
  return known === undefined;
}

/**
 * Where they are to be paid. Written directly, as nobody has the agents' keys,
 * and then looked at as every other number is.
 */
async function addNumber(
  { pool, vault, logger }: Omit<SeedDependencies, "ledger">,
  country: PayoutCountry,
  beneficiaryId: string,
  { phone, rail, agentId }: NonNullable<Household["enrollment"]>,
): Promise<void> {
  const id = seedId(`instrument:${beneficiaryId}`);
  const [token] = await vault.tokenise(id, country, [{ kind: "phone", value: phone }]);
  // Safaricom does not say whose a number is. Airtel says that it is theirs.
  const [nameCheck, nameScore] = rail === "mpesa-ke" ? ["not_supported", null] : ["match", 100];
  await withTransaction(pool, async (client) => {
    const { rowCount } = await client.query(
      `INSERT INTO payout_instruments
         (id, beneficiary_id, country, rail, number_token, agent_id, name_check, name_score)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
      [id, beneficiaryId, country, rail, token, agentId, nameCheck, nameScore],
    );
    if (rowCount === 0) return;
    await recordAudit(client, {
      producer: "registry-svc",
      actor: ACTOR,
      action: "payout_instrument.registered",
      target: { type: "payout_instrument", id },
      before: null,
      after: { id, beneficiary_id: beneficiaryId, rail, number_token: token, agent_id: agentId },
    });
  });
  // If the vault is busy, the service itself looks a little later.
  await checkNumber({ pool, vault }, id).catch((error: unknown) => {
    logger.warn({ err: error }, "could not look for shared numbers yet; registry-svc will");
  });
}
