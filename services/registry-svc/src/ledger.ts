import type { PayoutCountry } from "@uplifta/contracts";

export interface Ledger {
  /** Opens a programme's accounts. Safe to repeat. Throws unless they are open. */
  openProgramme(programmeId: string, country: PayoutCountry): Promise<void>;
}

export function httpLedger(options: {
  baseUrl: string;
  token: () => Promise<string>;
  timeoutMs?: number;
}): Ledger {
  const { baseUrl, token, timeoutMs = 5000 } = options;
  return {
    async openProgramme(programmeId, country) {
      const response = await fetch(`${baseUrl}/programmes/${programmeId}/accounts`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${await token()}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ country }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error(`the ledger answered HTTP ${String(response.status)}`);
    },
  };
}
