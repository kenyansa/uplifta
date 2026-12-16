// What this service asks of risk-svc: may this gift go on (spec §6.3)?
import { toMinorString, type Money } from "@uplifta/money";
import { z } from "zod";

export type Stage = "gift" | "payment";
export type RiskOutcome = "allow" | "verify" | "block";

export interface RiskQuestion {
  screeningId: string;
  stage: Stage;
  donationId: string;
  donorId: string;
  method: "card" | "mpesa";
  amount: Money;
  /** Keyed hashes. risk-svc never sees an address, email, card or phone. */
  network: string | null;
  email: string | null;
  instrument: string | null;
  /** Only for large gifts, to look up in the sanctions list. Nobody stores it. */
  fullName: string | null;
  late: boolean;
  payment: "paid" | "declined" | null;
}

export interface Risk {
  /** Safe to repeat with one screeningId. Throws RiskUnclear when there is no answer. */
  screen(question: RiskQuestion): Promise<RiskOutcome>;
}

export class RiskUnclear extends Error {
  override readonly name = "RiskUnclear";
}

const answer = z.object({ outcome: z.enum(["allow", "verify", "block"]) });

export function httpRisk(options: {
  baseUrl: string;
  token: () => Promise<string>;
  timeoutMs?: number;
}): Risk {
  const { baseUrl, token, timeoutMs = 3000 } = options;
  return {
    async screen(question) {
      let response: Response;
      let body: unknown;
      try {
        response = await fetch(`${baseUrl}/screenings`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${await token()}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            screening_id: question.screeningId,
            stage: question.stage,
            donation_id: question.donationId,
            donor_id: question.donorId,
            method: question.method,
            amount: {
              amount_minor: toMinorString(question.amount),
              currency: question.amount.currency,
            },
            network_hash: question.network,
            email_hash: question.email,
            instrument_hash: question.instrument,
            full_name: question.fullName,
            late: question.late,
            payment: question.payment,
          }),
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
        body = await response.json();
      } catch (error) {
        throw new RiskUnclear("risk-svc did not answer", { cause: error });
      }
      const read = answer.safeParse(body);
      if (!response.ok || !read.success) {
        throw new RiskUnclear(`risk-svc answered HTTP ${String(response.status)}`);
      }
      return read.data.outcome;
    },
  };
}
