// What this service asks of the ledger: where a gift is, and to set its money
// aside before the gateway is asked to give it back (ADR-0007).
import { toMinorString, type Money } from "@uplifta/money";
import { z } from "zod";

/** How far payouts have come with a gift; null while no programme has it. */
export type Disbursement = "not_started" | "pending" | "disbursed" | null;

export const COVERAGE_SOURCES = ["general_reserve"] as const;
export type CoverageSource = (typeof COVERAGE_SOURCES)[number];

export interface HoldRequest {
  refundId: string;
  donationId: string;
  amount: Money;
  coverage: CoverageSource | null;
}

export interface Ledger {
  /** Throws LedgerUnclear when it cannot say. */
  disbursementOf(donationId: string): Promise<Disbursement>;
  /** Safe to repeat. Throws LedgerRefusal for a definite no, LedgerUnclear otherwise. */
  holdRefund(hold: HoldRequest): Promise<void>;
}

/** The ledger will not do it, and nothing was held. */
export class LedgerRefusal extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`the ledger refused: ${code}`);
    this.name = "LedgerRefusal";
    this.code = code;
  }
}
/** No answer, or not yet: it may have been done. Ask again with the same id. */
export class LedgerUnclear extends Error {
  override readonly name = "LedgerUnclear";
}

/** Final answers. Anything else, such as a gift it has not booked yet, can change. */
const REFUSALS = new Set([
  "gift_disbursed",
  "insufficient_funds",
  "refund_mismatch",
  "posting_conflict",
]);

const problem = z.object({ code: z.string() });
const place = z.object({
  disbursement: z.enum(["not_started", "pending", "disbursed"]).nullable(),
});

export function httpLedger(options: {
  baseUrl: string;
  token: () => Promise<string>;
  timeoutMs?: number;
}): Ledger {
  const { baseUrl, token, timeoutMs = 5000 } = options;
  const call = async (path: string, body?: object): Promise<{ ok: boolean; body: unknown }> => {
    try {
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
      return { ok: response.ok, body: await response.json() };
    } catch (error) {
      throw new LedgerUnclear("the ledger did not answer", { cause: error });
    }
  };
  const codeOf = (body: unknown) => problem.safeParse(body).data?.code ?? "unknown";

  return {
    async disbursementOf(donationId) {
      const { ok, body } = await call(`/gifts/${donationId}`);
      if (ok) return place.parse(body).disbursement;
      // Paid a moment ago, and on its way to the ledger: no programme has it.
      if (codeOf(body) === "gift_not_found") return null;
      throw new LedgerUnclear(`the ledger answered ${codeOf(body)}`);
    },
    async holdRefund({ refundId, donationId, amount, coverage }) {
      const { ok, body } = await call("/refund-holds", {
        refund_id: refundId,
        donation_id: donationId,
        amount: { amount_minor: toMinorString(amount), currency: amount.currency },
        coverage_source: coverage,
      });
      if (ok) return;
      const code = codeOf(body);
      if (REFUSALS.has(code)) throw new LedgerRefusal(code);
      throw new LedgerUnclear(`the ledger answered ${code}`);
    },
  };
}
