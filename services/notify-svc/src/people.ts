// Asks registry-svc how to write to somebody, and vault-svc for the number.
import { z } from "zod";
import type { People } from "./sms.ts";

interface Peer {
  baseUrl: string;
  token: () => Promise<string>;
}

async function ask<T extends z.ZodType>(
  name: string,
  { baseUrl, token }: Peer,
  path: string,
  answer: T,
  body?: object,
): Promise<z.output<T>> {
  const response = await fetch(baseUrl + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${await token()}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  const found = answer.safeParse(await response.json().catch(() => undefined));
  // Without what was answered: it may be a phone number.
  if (!response.ok || !found.success) {
    throw new Error(`${name} answered HTTP ${String(response.status)}, not what we asked for`);
  }
  return found.data;
}

const contactAnswer = z.object({ language: z.string(), phone_token: z.string().nullable() });
const phoneAnswer = z.object({ kind: z.literal("phone"), value: z.string().min(1) });

export function httpPeople({ registry, vault }: { registry: Peer; vault: Peer }): People {
  return {
    async contact(id) {
      const path = `/beneficiaries/${id}/contact`;
      const found = await ask("registry-svc", registry, path, contactAnswer);
      return { language: found.language, phoneToken: found.phone_token };
    },
    async openPhone(token, reason) {
      const path = `/tokens/${token}/detokenise`;
      return (await ask("vault-svc", vault, path, phoneAnswer, { reason })).value;
    },
  };
}

/** Who calls, and their grievances: registry-svc keeps them (ADR-0013). */
export interface Grievances {
  caller(phone: string): Promise<Caller>;
  file(grievance: {
    channel: "ussd" | "sms";
    sourceId: string;
    phone: string;
    kind: string;
    words: string | null;
  }): Promise<{ number: string; holding: boolean }>;
}
export interface Caller {
  /** Undefined: a number from a country without programmes. */
  country: string | undefined;
  beneficiary: { id: string; status: string; language: string } | null;
}

const callerAnswer = z.object({
  country: z.string(),
  beneficiary: z.object({ id: z.string(), status: z.string(), language: z.string() }).nullable(),
});
const filedAnswer = z.object({ number: z.string(), holding: z.boolean() });

/** A number from a country without programmes. */
export class NotOurCountry extends Error {}

export function httpGrievances(registry: Peer): Grievances {
  const post = async <T extends z.ZodType>(path: string, body: object, answer: T) => {
    const response = await fetch(registry.baseUrl + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await registry.token()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    const json: unknown = await response.json().catch(() => undefined);
    if (response.status === 422) throw new NotOurCountry("no programme in that country");
    const found = answer.safeParse(json);
    // Without what was answered or asked: both hold a phone number.
    if (!response.ok || !found.success) {
      throw new Error(`registry-svc answered HTTP ${String(response.status)}`);
    }
    return found.data;
  };
  return {
    async caller(phone) {
      try {
        return await post("/callers", { phone }, callerAnswer);
      } catch (error) {
        if (error instanceof NotOurCountry) return { country: undefined, beneficiary: null };
        throw error;
      }
    },
    async file({ channel, sourceId, phone, kind, words }) {
      return post("/grievances", { channel, source_id: sourceId, phone, kind, words }, filedAnswer);
    },
  };
}
