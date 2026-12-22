// Where a donor's own gifts went, by programme (§10, D44): never a
// beneficiary. The donor is known to us by their sign-in; events name them by
// donation-svc's id, which donation-svc gives us for their sign-in alone.
import type { Queryable } from "@uplifta/db";
import { fromMinor, type CurrencyCode, type Money } from "@uplifta/money";
import { z } from "zod";
import { FUND, programmeMoney, ratio } from "./figures.ts";

export interface Donors {
  /** donation-svc's id for whoever signed in as `subject`; null if they never gave. */
  idOf(subject: string): Promise<string | null>;
}

export interface Peer {
  baseUrl: string;
  token: () => Promise<string>;
  timeoutMs?: number;
}

const answer = z.object({ donor_id: z.string().nullable() });

/** Asks donation-svc, as a service only it lets ask (ADR-0014). */
export function httpDonors({ baseUrl, token, timeoutMs = 5_000 }: Peer): Donors {
  return {
    async idOf(subject) {
      const response = await fetch(`${baseUrl}/donors/${encodeURIComponent(subject)}`, {
        headers: { authorization: `Bearer ${await token()}` },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        throw new Error(`donation-svc answered HTTP ${String(response.status)} for a donor`);
      }
      return answer.parse(await response.json()).donor_id;
    },
  };
}

export interface GiftShare {
  programme_id: string;
  country: string;
  amount: Money;
  in_dollars: Money;
  programme_delivered_share: number | null;
}

export interface Gift {
  donation_id: string;
  amount: Money;
  given_at: string;
  programmes: GiftShare[];
}

/** The donor's gifts, newest first, each with what every programme received of it. */
export async function giftsOf(db: Queryable, donorId: string): Promise<Gift[]> {
  const { rows } = await db.query<{
    donationId: string;
    amount: string;
    currency: CurrencyCode;
    givenAt: Date;
    programmeId: string | null;
    country: string | null;
    part: string | null;
    inDollars: string | null;
  }>(
    `WITH given AS (
       SELECT a.donation_id, a.programme_id, sum(a.amount) AS part, sum(a.fund_amount) AS in_dollars
         FROM gift_allocations a JOIN gifts g USING (donation_id) WHERE g.donor_id = $1
        GROUP BY a.donation_id, a.programme_id),
     back AS (
       SELECT r.donation_id, r.programme_id, sum(r.amount) AS part, sum(r.fund_amount) AS in_dollars
         FROM allocation_reversals r JOIN gifts g USING (donation_id) WHERE g.donor_id = $1
        GROUP BY r.donation_id, r.programme_id)
     SELECT g.donation_id AS "donationId", g.amount::text AS amount, g.currency, g.given_at AS "givenAt",
            p.programme_id AS "programmeId", p.country,
            (given.part - coalesce(back.part, 0))::text AS part,
            (given.in_dollars - coalesce(back.in_dollars, 0))::text AS "inDollars"
       FROM gifts g
       LEFT JOIN given ON given.donation_id = g.donation_id
       LEFT JOIN back ON back.donation_id = given.donation_id AND back.programme_id = given.programme_id
       LEFT JOIN programmes p ON p.programme_id = given.programme_id
      WHERE g.donor_id = $1
      ORDER BY g.given_at DESC, g.donation_id DESC, p.programme_id
      LIMIT 1000`,
    [donorId],
  );
  const shares = new Map(
    (await programmeMoney(db)).map((p) => [
      p.programmeId,
      ratio(p.delivered.amount, p.received.amount),
    ]),
  );
  const gifts = new Map<string, Gift>();
  for (const row of rows) {
    const gift = gifts.get(row.donationId) ?? {
      donation_id: row.donationId,
      amount: fromMinor(row.amount, row.currency),
      given_at: row.givenAt.toISOString(),
      programmes: [],
    };
    gifts.set(row.donationId, gift);
    if (row.programmeId === null || row.part === null || row.inDollars === null) continue;
    if (BigInt(row.part) <= 0n) continue;
    const share = shares.get(row.programmeId) ?? null;
    gift.programmes.push({
      programme_id: row.programmeId,
      country: row.country ?? "",
      amount: fromMinor(row.part, row.currency),
      in_dollars: fromMinor(row.inDollars, FUND),
      programme_delivered_share: share === null ? null : Math.min(share, 1),
    });
  }
  return [...gifts.values()];
}
