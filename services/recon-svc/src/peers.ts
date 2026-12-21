// What recon-svc asks of others: statements, rates, and postings.
import type { Rail } from "@uplifta/contracts";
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
