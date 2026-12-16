// Calls to our other services.
import { z } from "zod";

export interface Peer {
  baseUrl: string;
  token: () => Promise<string>;
  timeoutMs?: number;
}

/** A definite no. Nothing was done. */
export class Refusal extends Error {
  readonly code: string;
  constructor(service: string, code: string) {
    super(`${service} refused: ${code}`);
    this.name = "Refusal";
    this.code = code;
  }
}

const problem = z.object({ code: z.string() });

/**
 * Throws Refusal for the codes in `refusals`. Anything else that is not a
 * yes throws an ordinary error: it may have been done, so ask again.
 */
export async function ask<T extends z.ZodType>(
  service: string,
  { baseUrl, token, timeoutMs = 10_000 }: Peer,
  request: { path: string; body?: object; answer: T; refusals?: readonly string[] },
): Promise<z.output<T>> {
  const { path, body, answer, refusals = [] } = request;
  const response = await fetch(baseUrl + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${await token()}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text: unknown = await response.json().catch(() => undefined);
  if (response.ok) return answer.parse(text);
  const code = problem.safeParse(text).data?.code ?? "unknown";
  if (response.status < 500 && refusals.includes(code)) throw new Refusal(service, code);
  throw new Error(`${service} answered HTTP ${String(response.status)}: ${code}`);
}
