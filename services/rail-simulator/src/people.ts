// The mock national ID registers (§9.2 KYB-4): made-up people only.
import type { PayoutCountry } from "@uplifta/contracts";
import { withTransaction, type Pool } from "@uplifta/db";
import { numberHash } from "./payments.ts";

export interface Person {
  country: PayoutCountry;
  nationalId: string;
  fullName: string;
  /** A day, as 1987-06-05. */
  dateOfBirth: string;
}

const compact = (id: string) => id.replace(/[\s-]/g, "").toUpperCase();

/** Adds somebody, or replaces them. `numbers` are phones and accounts in their name. */
export async function keepPerson(
  pool: Pool,
  person: Person,
  numbers: readonly { number: string; name: string; simSwappedAt?: string | undefined }[],
): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO people (country, national_id, full_name, date_of_birth)
       VALUES ($1, $2, $3, $4) ON CONFLICT (country, national_id) DO UPDATE
         SET full_name = excluded.full_name, date_of_birth = excluded.date_of_birth`,
      [person.country, compact(person.nationalId), person.fullName, person.dateOfBirth],
    );
    for (const { number, name, simSwappedAt } of numbers) {
      await client.query(
        `INSERT INTO account_names (number_hash, name) VALUES ($1, $2)
         ON CONFLICT (number_hash) DO UPDATE SET name = excluded.name`,
        [numberHash(number), name],
      );
      if (simSwappedAt === undefined) continue;
      await client.query(
        `INSERT INTO sim_swaps (number_hash, swapped_at) VALUES ($1, $2)
         ON CONFLICT (number_hash) DO UPDATE SET swapped_at = excluded.swapped_at`,
        [numberHash(number), simSwappedAt],
      );
    }
  });
}

export async function findPerson(
  pool: Pool,
  country: PayoutCountry,
  nationalId: string,
): Promise<Person | undefined> {
  const { rows } = await pool.query<Person>(
    `SELECT country, national_id AS "nationalId", full_name AS "fullName",
            date_of_birth::text AS "dateOfBirth"
       FROM people WHERE country = $1 AND national_id = $2`,
    [country, compact(nationalId)],
  );
  return rows[0];
}

/** When a number was last given another SIM card, as its carrier would tell. */
export async function simSwappedAt(pool: Pool, number: string): Promise<Date | null> {
  const { rows } = await pool.query<{ at: Date }>(
    "SELECT swapped_at AS at FROM sim_swaps WHERE number_hash = $1",
    [numberHash(number)],
  );
  return rows[0]?.at ?? null;
}
