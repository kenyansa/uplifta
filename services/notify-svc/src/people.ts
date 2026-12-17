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
