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
  numbers: readonly { number: string; name: string }[],
): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO people (country, national_id, full_name, date_of_birth)
       VALUES ($1, $2, $3, $4) ON CONFLICT (country, national_id) DO UPDATE
         SET full_name = excluded.full_name, date_of_birth = excluded.date_of_birth`,
      [person.country, compact(person.nationalId), person.fullName, person.dateOfBirth],
    );
    for (const { number, name } of numbers) {
      await client.query(
        `INSERT INTO account_names (number_hash, name) VALUES ($1, $2)
         ON CONFLICT (number_hash) DO UPDATE SET name = excluded.name`,
        [numberHash(number), name],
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
