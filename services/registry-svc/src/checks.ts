// What others know about somebody: the national ID register, and the rail that
// would pay them. The vault compares it with what we hold, so that no name is
// read here (§5.5).
import { RAILS, type PayoutCountry, type Rail } from "@uplifta/contracts";
import { z } from "zod";

export interface IdRegistry {
  /** Null: nobody has that number. Throws if it cannot say. */
  find(
    country: PayoutCountry,
    nationalId: string,
  ): Promise<{ fullName: string; dateOfBirth: string } | null>;
}
export interface AccountNames {
  /** Throws if the rail cannot say now. */
  find(account: {
    rail: Rail;
    number: string;
    bankCode: string | null;
  }): Promise<{ account: "found"; name: string } | { account: "not_found" | "not_supported" }>;
}

export interface SimSwaps {
  /** When the carrier last gave this phone another SIM card. Throws if it cannot say. */
  find(rail: Rail, phone: string): Promise<Date | null>;
}

interface Peer {
  baseUrl: string;
  token: () => Promise<string>;
  timeoutMs?: number;
}

async function ask<T extends z.ZodType>(
  { baseUrl, token, timeoutMs = 8000 }: Peer,
  path: string,
  body: object,
  answer: T,
): Promise<z.output<T>> {
  const response = await fetch(baseUrl + path, {
    method: "POST",
    headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  // Nothing of the answer: what we sent was personal.
  if (!response.ok) throw new Error(`HTTP ${String(response.status)} from a check`);
  return answer.parse(await response.json());
}

const CODES: Record<PayoutCountry, string> = {
  KE: "254",
  UG: "256",
  TZ: "255",
  MW: "265",
  BW: "267",
};
/** As +254712345678. Only for numbers that the vault has taken for phone numbers. */
export function international(phone: string, country: PayoutCountry): string {
  const digits = phone.replace(/\D/g, "").replace(/^00/, "");
  const code = CODES[country];
  const full = digits.startsWith(code) && digits.length >= code.length + 8;
  return `+${full ? digits : code + digits.replace(/^0/, "")}`;
}

const person = z.object({ full_name: z.string().min(1), date_of_birth: z.iso.date() });

export function httpIdRegistry(peer: Peer): IdRegistry {
  return {
    async find(country, nationalId) {
      const { person: found } = await ask(
        peer,
        `/id-registries/${country}/lookups`,
        { national_id: nationalId },
        z.object({ person: person.nullable() }),
      );
      return found && { fullName: found.full_name, dateOfBirth: found.date_of_birth };
    },
  };
}

const accountAnswer = z.union([
  z.object({ account: z.literal("found"), name: z.string().min(1) }),
  z.object({ account: z.enum(["not_found", "not_supported"]) }),
]);

export function httpAccountNames(peer: Peer): AccountNames {
  return {
    find: ({ rail, number, bankCode }) =>
      ask(
        peer,
        "/account-names",
        bankCode === null
          ? { rail, phone: international(number, RAILS[rail].country) }
          : { rail, account: number.replace(/[\s-]/g, "").toUpperCase(), bank_code: bankCode },
        accountAnswer,
      ),
  };
}

export function httpSimSwaps(peer: Peer): SimSwaps {
  return {
    async find(rail, phone) {
      const { swapped_at: at } = await ask(
        peer,
        "/sim-swaps/lookups",
        { phone: international(phone, RAILS[rail].country) },
        z.object({ swapped_at: z.iso.datetime().nullable() }),
      );
      return at === null ? null : new Date(at);
    },
  };
}
