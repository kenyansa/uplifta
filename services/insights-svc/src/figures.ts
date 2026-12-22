// The figures of §10, read from Insights' own models. Money is summed from
// the ledger's lines (D44); counts, the funnel and times from domain events.
import { PAYOUT_CURRENCY, type PayoutCountry } from "@uplifta/contracts";
import type { Queryable } from "@uplifta/db";
import {
  convert,
  fromMinor,
  fxRate,
  minorUnitScale,
  sum,
  type CurrencyCode,
  type Money,
} from "@uplifta/money";
import { PAID } from "./models.ts";
import { suppress } from "./suppress.ts";

/** Programme funds are held in dollars (§2.1). */
export const FUND = "USD" satisfies CurrencyCode;
const DAY_MS = 86_400_000;

/** Countries and programmes a reader works in; `*` is all. Undefined: everything (public). */
export interface Scope {
  countries: readonly string[];
  programmes: readonly string[];
}
const SCOPED = (country: string, programme: string, from: number) =>
  `('*' = ANY($${String(from)}::text[]) OR ${country} = ANY($${String(from)}))
   AND ('*' = ANY($${String(from + 1)}::text[]) OR ${programme}::text = ANY($${String(from + 1)}))`;
const ALL: Scope = { countries: ["*"], programmes: ["*"] };
const params = (scope: Scope) => [scope.countries, scope.programmes];

const paidList = `ARRAY[${PAID.map((s) => `'${s}'`).join(", ")}]`;

/** A ratio for display, never for money: `part / whole`, or null when there is no whole. */
export const ratio = (part: bigint, whole: bigint): number | null =>
  whole === 0n ? null : Number((part * 1_000_000n) / whole) / 1_000_000;

export interface ProgrammeMoney {
  programmeId: string;
  country: string;
  /** Put into its fund (gifts allocated, or any other funding), less refunds taken back out. */
  received: Money;
  /** What left its reserve for a rail's float: paid to beneficiaries. */
  delivered: Money;
}

/**
 * By programme, in dollars, from the ledger's own lines: what came into its
 * fund, less what refunds took back out, and what was paid. Money coming back
 * from its own reserve (a release, which also closes a reservation) is
 * neither received nor paid. So received less delivered is always what its
 * fund and reserve hold.
 */
export async function programmeMoney(db: Queryable, scope: Scope = ALL): Promise<ProgrammeMoney[]> {
  const { rows } = await db.query<{
    programmeId: string;
    country: string;
    received: string;
    delivered: string;
  }>(
    `WITH flows AS (
       SELECT split_part(account_code, ':', 2)::uuid AS programme_id, split_part(account_code, ':', 1) AS account,
              posting_kind, debits, credits
         FROM ledger_flows
        WHERE currency = $1 AND split_part(account_code, ':', 1) IN ('programme_fund', 'payout_reserved'))
     SELECT p.programme_id AS "programmeId", p.country,
            coalesce(sum(f.credits) FILTER (WHERE f.account = 'programme_fund' AND f.posting_kind <> 'reservation_closed'), 0)
              - coalesce(sum(f.debits) FILTER (WHERE f.account = 'programme_fund' AND f.posting_kind = 'deallocated'), 0)
              AS received,
            coalesce(sum(f.debits) FILTER (WHERE f.account = 'payout_reserved' AND f.posting_kind = 'reservation_closed'), 0)
              - coalesce(sum(f.credits) FILTER (WHERE f.account = 'programme_fund' AND f.posting_kind = 'reservation_closed'), 0)
              AS delivered
       FROM programmes p LEFT JOIN flows f ON f.programme_id = p.programme_id
      WHERE ${SCOPED("p.country", "p.programme_id", 2)}
      GROUP BY p.programme_id, p.country ORDER BY p.country, p.programme_id`,
    [FUND, ...params(scope)],
  );
  return rows.map((row) => ({
    programmeId: row.programmeId,
    country: row.country,
    received: fromMinor(row.received, FUND),
    delivered: fromMinor(row.delivered, FUND),
  }));
}

export interface ByCurrency {
  currency: CurrencyCode;
  /** Gifts received, before fees, refunds and disputes. */
  raised: Money;
  /** Kept by gateways and rails, and fees lost on gifts that went back. */
  fees: Money;
}

/** Gifts and fees in each currency, from the ledger's lines. Not scoped: gifts belong to no country yet. */
export async function byCurrency(db: Queryable): Promise<ByCurrency[]> {
  const { rows } = await db.query<{ currency: CurrencyCode; raised: string; fees: string }>(
    `SELECT currency,
            coalesce(sum(credits) FILTER (WHERE account_code LIKE 'unallocated_donations:%'
                                            AND source_type = 'donation' AND posting_kind = 'received'), 0) AS raised,
            coalesce(sum(debits - credits) FILTER (WHERE account_code LIKE 'processing_fees:%'
                                                     OR account_code LIKE 'fee_adjustments:%'), 0) AS fees
       FROM ledger_flows GROUP BY currency ORDER BY currency`,
  );
  return rows
    .map((row) => ({
      currency: row.currency,
      raised: fromMinor(row.raised, row.currency),
      fees: fromMinor(row.fees, row.currency),
    }))
    .filter((row) => row.raised.amount !== 0n || row.fees.amount !== 0n);
}

/**
 * Fees in dollars, each currency at the average rate its gifts were put into
 * programmes at (from `allocation.made`). Fees in a currency no gift was
 * allocated from have no such rate, and are counted apart.
 */
export async function feesInDollars(
  db: Queryable,
  fees: readonly ByCurrency[],
): Promise<{ total: Money; withoutRate: CurrencyCode[] }> {
  const { rows } = await db.query<{ currency: CurrencyCode; given: string; funded: string }>(
    `SELECT currency, sum(amount)::text AS given, sum(fund_amount)::text AS funded
       FROM gift_allocations GROUP BY currency`,
  );
  const rates = new Map(rows.map((row) => [row.currency, row]));
  const parts: Money[] = [];
  const withoutRate: CurrencyCode[] = [];
  for (const { currency, fees: fee } of fees) {
    if (fee.amount === 0n) continue;
    if (currency === FUND) {
      parts.push(fee);
      continue;
    }
    const known = rates.get(currency);
    if (known === undefined || BigInt(known.given) === 0n || BigInt(known.funded) === 0n) {
      withoutRate.push(currency);
      continue;
    }
    // funded/given in minor units, as a rate of whole units.
    const rate = fxRate({
      id: `insights-average:${currency}`,
      from: currency,
      to: FUND,
      numerator: BigInt(known.funded) * minorUnitScale(currency),
      denominator: BigInt(known.given) * minorUnitScale(FUND),
    });
    parts.push(convert(fee, rate).converted);
  }
  return { total: sum(parts, FUND), withoutRate };
}

export interface Funnel {
  programmeId: string;
  country: string;
  censused: number;
  enrolled: number;
  verified: number;
  approved: number;
  paid: number;
}

/** censused → enrolled → verified → approved → paid, by programme (§10). */
export async function funnel(db: Queryable, scope: Scope = ALL): Promise<Funnel[]> {
  const { rows } = await db.query<Funnel>(
    `SELECT b.programme_id AS "programmeId", b.country,
            count(*) FILTER (WHERE b.censused_at IS NOT NULL OR b.enrolled_at IS NOT NULL)::int AS censused,
            count(*) FILTER (WHERE b.enrolled_at IS NOT NULL)::int AS enrolled,
            count(*) FILTER (WHERE b.verified_at IS NOT NULL)::int AS verified,
            count(*) FILTER (WHERE b.approved_at IS NOT NULL)::int AS approved,
            count(*) FILTER (WHERE EXISTS (SELECT FROM transfers t WHERE t.beneficiary_id = b.beneficiary_id
                                             AND t.status = ANY(${paidList})))::int AS paid
       FROM beneficiaries b
      WHERE ${SCOPED("b.country", "b.programme_id", 1)}
      GROUP BY b.programme_id, b.country ORDER BY b.country, b.programme_id`,
    params(scope),
  );
  return rows;
}

export interface TimeToCash {
  key: string;
  /** Paid, of those approved. */
  people: number;
  averageDays: number | null;
  medianDays: number | null;
}

/** From approval to their first payment, by programme or by country. */
export async function timeToCash(
  db: Queryable,
  by: "programme" | "country" | "all",
  scope: Scope = ALL,
): Promise<TimeToCash[]> {
  const key = { programme: "b.programme_id::text", country: "b.country", all: "'all'::text" }[by];
  const { rows } = await db.query<{
    key: string;
    people: number;
    average: number | null;
    median: number | null;
  }>(
    `WITH first_paid AS (
       SELECT beneficiary_id, min(paid_at) AS paid_at FROM transfers
        WHERE status = ANY(${paidList}) AND paid_at IS NOT NULL GROUP BY beneficiary_id)
     SELECT ${key} AS key, count(*)::int AS people,
            avg(extract(epoch FROM f.paid_at - b.approved_at) * 1000)::float8 AS average,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM f.paid_at - b.approved_at) * 1000)::float8 AS median
       FROM beneficiaries b JOIN first_paid f USING (beneficiary_id)
      WHERE b.approved_at IS NOT NULL AND f.paid_at >= b.approved_at
        AND ${SCOPED("b.country", "b.programme_id", 1)}
      GROUP BY ${key} ORDER BY ${key}`,
    params(scope),
  );
  const days = (ms: number | null) => (ms === null ? null : Math.round((ms / DAY_MS) * 10) / 10);
  return rows.map((row) => ({
    key: row.key,
    people: row.people,
    averageDays: days(row.average),
    medianDays: days(row.median),
  }));
}

export interface RailSuccess {
  rail: string;
  paid: number;
  failed: number;
  /** Neither yet: on their way, unknown, or with a person. */
  pending: number;
  /** Paid, of those that ended. */
  successRate: number | null;
}

/** By rail, each payment as its newest news has it. */
export async function railSuccess(db: Queryable, scope: Scope = ALL): Promise<RailSuccess[]> {
  const { rows } = await db.query<{ rail: string; paid: number; failed: number; pending: number }>(
    `SELECT rail,
            count(*) FILTER (WHERE status = ANY(${paidList}))::int AS paid,
            count(*) FILTER (WHERE status IN ('failed', 'reserve_released'))::int AS failed,
            count(*) FILTER (WHERE NOT (status = ANY(${paidList}))
                               AND status NOT IN ('failed', 'reserve_released', 'cancelled', 'held'))::int AS pending
       FROM transfers t WHERE ${SCOPED("t.country", "t.programme_id", 1)}
      GROUP BY rail ORDER BY rail`,
    params(scope),
  );
  return rows.map((row) => ({
    ...row,
    successRate: ratio(BigInt(row.paid), BigInt(row.paid + row.failed)),
  }));
}

export interface FraudFigures {
  key: string;
  openCases: number;
  paid: Money;
  /** Paid to people found to be fraud. */
  lost: Money;
  rate: number | null;
}

/**
 * Open fraud cases and what was paid to people found to be fraud, of all
 * that was paid, by country: each country pays in its own currency.
 */
export async function fraud(db: Queryable, scope: Scope = ALL): Promise<FraudFigures[]> {
  const { rows } = await db.query<{
    key: PayoutCountry;
    paid: string;
    lost: string;
    open: number;
  }>(
    `WITH fraudulent AS (
       SELECT DISTINCT unnest(fraud_ids) AS beneficiary_id FROM fraud_cases WHERE fraud),
     paid AS (
       SELECT t.country, sum(t.amount) AS paid,
              coalesce(sum(t.amount) FILTER (WHERE t.beneficiary_id IN (SELECT beneficiary_id FROM fraudulent)), 0) AS lost
         FROM transfers t
        WHERE t.status = ANY(${paidList}) AND ${SCOPED("t.country", "t.programme_id", 1)}
        GROUP BY t.country),
     open AS (
       SELECT c.country, count(*)::int AS open FROM fraud_cases c
        WHERE c.status <> 'closed' AND ${SCOPED("c.country", "c.programme_id", 1)}
        GROUP BY c.country)
     SELECT coalesce(p.country, o.country) AS key, coalesce(p.paid, 0)::text AS paid,
            coalesce(p.lost, 0)::text AS lost, coalesce(o.open, 0) AS open
       FROM paid p FULL JOIN open o ON o.country = p.country
      ORDER BY 1`,
    params(scope),
  );
  return rows.map((row) => {
    const currency = PAYOUT_CURRENCY[row.key];
    return {
      key: row.key,
      openCases: row.open,
      paid: fromMinor(row.paid, currency),
      lost: fromMinor(row.lost, currency),
      rate: ratio(BigInt(row.lost), BigInt(row.paid)),
    };
  });
}

export interface ReconFigures {
  rail: string;
  items: number;
  matched: number;
  matchRate: number | null;
  openCases: number;
  overdueCases: number;
}

/** The match rate of each rail over its last matches, and its open exceptions. Finance's, not scoped by country. */
export async function recon(db: Queryable, since: string, now: Date): Promise<ReconFigures[]> {
  const { rows } = await db.query<{
    rail: string;
    items: number;
    matched: number;
    open: number;
    overdue: number;
  }>(
    `WITH runs AS (SELECT rail, sum(items)::int AS items, sum(matched)::int AS matched
                     FROM recon_runs WHERE day >= $1::date GROUP BY rail),
          cases AS (SELECT rail, count(*)::int AS open,
                           count(*) FILTER (WHERE due_at < $2)::int AS overdue
                      FROM recon_cases WHERE status <> 'resolved' GROUP BY rail)
     SELECT coalesce(r.rail, c.rail) AS rail, coalesce(r.items, 0) AS items,
            coalesce(r.matched, 0) AS matched, coalesce(c.open, 0) AS open,
            coalesce(c.overdue, 0) AS overdue
       FROM runs r FULL JOIN cases c ON c.rail = r.rail ORDER BY 1`,
    [since, now],
  );
  return rows.map((row) => ({
    rail: row.rail,
    items: row.items,
    matched: row.matched,
    matchRate: ratio(BigInt(row.matched), BigInt(row.items)),
    openCases: row.open,
    overdueCases: row.overdue,
  }));
}

/** Who was paid, by country: the people reached. */
async function reached(db: Queryable): Promise<Map<string, number>> {
  const { rows } = await db.query<{ country: string; people: number }>(
    `SELECT country, count(DISTINCT beneficiary_id)::int AS people FROM transfers
      WHERE status = ANY(${paidList}) GROUP BY country`,
  );
  return new Map(rows.map((row) => [row.country, row.people]));
}

export async function lastEventAt(db: Queryable): Promise<Date | null> {
  const { rows } = await db.query<{ at: Date }>("SELECT last_event_at AS at FROM freshness");
  return rows[0]?.at ?? null;
}

export interface PublicCountry {
  country: string;
  /** Into its programmes, in dollars: about money, not families, so always shown. */
  raised: Money;
  /** Null: fewer than 10 families, or would let such a figure be worked out (D46). */
  beneficiaries: number | null;
  delivered: Money | null;
  averageDaysToCash: number | null;
  fraudLossRate: number | null;
}

export interface PublicImpact {
  raised: Money;
  delivered: Money | null;
  beneficiaries: number | null;
  countries: number;
  averageDaysToCash: number | null;
  fraudLossRate: number | null;
  byCountry: PublicCountry[];
  updatedAt: Date | null;
}

/** §10's public figures, per country and in all, never finer, with small groups hidden (D46). */
export async function publicImpact(db: Queryable): Promise<PublicImpact> {
  const programmes = await programmeMoney(db);
  const people = await reached(db);
  const times = new Map((await timeToCash(db, "country")).map((t) => [t.key, t]));
  const losses = new Map((await fraud(db)).map((f) => [f.key, f]));
  const countries = [
    ...new Set(programmes.map((p) => p.country).concat([...people.keys()])),
  ].sort();
  const { hidden, totalHidden } = suppress(
    countries.map((country) => ({ key: country, beneficiaries: people.get(country) ?? 0 })),
  );
  const inFund = (country: string, field: "received" | "delivered") =>
    sum(
      programmes.filter((p) => p.country === country).map((p) => p[field]),
      FUND,
    );

  const byCountry = countries.map((country): PublicCountry => {
    const shown = !hidden.has(country);
    return {
      country,
      raised: inFund(country, "received"),
      beneficiaries: shown ? (people.get(country) ?? 0) : null,
      delivered: shown ? inFund(country, "delivered") : null,
      averageDaysToCash: shown ? (times.get(country)?.averageDays ?? null) : null,
      fraudLossRate: shown ? (losses.get(country)?.rate ?? null) : null,
    };
  });

  const delivered = sum(
    programmes.map((p) => p.delivered),
    FUND,
  );
  const allPeople = [...people.values()].reduce((n, p) => n + p, 0);
  // In all: each country's rate weighed by what it delivered, in dollars.
  let weighed = 0;
  let weight = 0;
  for (const country of countries) {
    const rate = losses.get(country)?.rate;
    const part = Number(inFund(country, "delivered").amount);
    if (rate === null || rate === undefined || part === 0) continue;
    weighed += rate * part;
    weight += part;
  }
  const [inAll] = await timeToCash(db, "all");
  const averageDays = inAll?.averageDays ?? null;

  return {
    raised: sum(
      programmes.map((p) => p.received),
      FUND,
    ),
    delivered: totalHidden ? null : delivered,
    beneficiaries: totalHidden ? null : allPeople,
    countries: countries.filter((c) => (people.get(c) ?? 0) > 0).length,
    averageDaysToCash: totalHidden ? null : averageDays,
    fraudLossRate: totalHidden || weight === 0 ? null : Math.round((weighed / weight) * 1e6) / 1e6,
    byCountry,
    updatedAt: await lastEventAt(db),
  };
}
