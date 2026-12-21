// What recon-svc asks of others: statements, rates, and postings.
import type { Rail } from "@uplifta/contracts";
import { z } from "zod";
import type { Source } from "./statements.ts";

export interface Peer {
  baseUrl: string;
  token: () => Promise<string>;
  timeoutMs?: number;
}

/** A day's statement as text, from the simulator or payout-svc (D39). */
export const fetchStatementFrom =
  (peers: Record<Source, Peer>) =>
  async (source: Source, rail: Rail, day: string): Promise<string> => {
    const { baseUrl, token, timeoutMs = 30_000 } = peers[source];
    const response = await fetch(`${baseUrl}/statements/${rail}/${day}`, {
      headers: { authorization: `Bearer ${await token()}` },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`${source} answered HTTP ${String(response.status)} for a statement`);
    }
    return response.text();
  };

/** A definite no from a peer: nothing was done. */
export class Refusal extends Error {
  readonly code: string;
  constructor(service: string, code: string) {
    super(`${service} refused: ${code}`);
    this.name = "Refusal";
    this.code = code;
  }
}

/** A JSON answer. Throws Refusal for a 4xx with a code, anything else when unsure. */
async function ask(
  service: string,
  { baseUrl, token, timeoutMs = 10_000 }: Peer,
  path: string,
  body?: object,
): Promise<unknown> {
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
  if (response.ok) return text;
  const code =
    typeof text === "object" && text !== null && "code" in text && typeof text.code === "string"
      ? text.code
      : "unknown";
  if (response.status >= 400 && response.status < 500 && code !== "unknown") {
    throw new Refusal(service, code);
  }
  throw new Error(`${service} answered HTTP ${String(response.status)}: ${code}`);
}

export interface Rate {
  id: string;
  from: string;
  to: string;
  numerator: bigint;
  denominator: bigint;
}

export interface PostingLine {
  account: string;
  side: "debit" | "credit";
  amount: { amount_minor: string; currency: string };
}

export interface Ledger {
  latestRate(from: string, to: string): Promise<Rate>;
  /** Safe to repeat: the ledger books one entry for one source. Gives its id. */
  post(entry: {
    sourceId: string;
    postingKind: string;
    fxRateId: string | null;
    lines: readonly PostingLine[];
  }): Promise<string>;
}

const rateAnswer = z.object({
  rate_id: z.string(),
  from: z.string(),
  to: z.string(),
  numerator: z.string().regex(/^\d+$/),
  denominator: z.string().regex(/^\d+$/),
});

export function httpLedger(peer: Peer): Ledger {
  return {
    async latestRate(from, to) {
      const found = rateAnswer.parse(
        await ask("ledger-svc", peer, `/fx-rates/latest?from=${from}&to=${to}`),
      );
      if (found.from !== from || found.to !== to) throw new Error("the ledger gave another rate");
      return {
        id: found.rate_id,
        from,
        to,
        numerator: BigInt(found.numerator),
        denominator: BigInt(found.denominator),
      };
    },
    async post({ sourceId, postingKind, fxRateId, lines }) {
      const answer = z.object({ entry_id: z.string() }).parse(
        await ask("ledger-svc", peer, "/postings", {
          source_type: "recon_adjustment",
          source_id: sourceId,
          posting_kind: postingKind,
          fx_rate_id: fxRateId,
          lines,
        }),
      );
      return answer.entry_id;
    },
  };
}
