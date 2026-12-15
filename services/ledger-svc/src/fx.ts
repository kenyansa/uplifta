// Exchange rates (§5.1): snapshots that are never changed, each with the id
// that conversions record.
import { recordAudit } from "@uplifta/audit-client";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import {
  CURRENCY_CODES,
  fxRate,
  inverseRate,
  rateFromDecimal,
  type CurrencyCode,
  type FxRate,
} from "@uplifta/money";
import { LEDGER, auditedBy } from "./audit.ts";

/** Rates are kept against the reporting currency; every conversion has it on one side. */
const BASE: CurrencyCode = "USD";
const QUOTED = CURRENCY_CODES.filter((code) => code !== BASE);

export interface Quotes {
  /** When the source quoted them. */
  asOf: Date;
  /** Units of each currency for one US dollar, as exact decimal strings. */
  perDollar: Readonly<Record<string, string>>;
}

export interface FxRateProvider {
  readonly name: string;
  fetchQuotes(): Promise<Quotes>;
}

/** Made-up but realistic rates, so the demo needs no network. */
export const seededRates: FxRateProvider = {
  name: "seed",
  fetchQuotes: () =>
    Promise.resolve({
      asOf: new Date("2026-12-01T00:00:00Z"),
      perDollar: {
        GBP: "0.78",
        EUR: "0.93",
        JPY: "161.75",
        CAD: "1.44",
        AUD: "1.55",
        CHF: "0.87",
        KES: "130.25",
        UGX: "4150",
        TZS: "2690",
        MWK: "1742.5",
        BWP: "14.45",
      },
    }),
};

/**
 * Parses JSON with every number kept as the text it was written as: a rate
 * must never pass through a float.
 */
function parseExact(text: string): unknown {
  const keepSource = (_key: string, value: unknown, context?: { source?: string }): unknown =>
    typeof value === "number" ? context?.source : value;
  return JSON.parse(text, keepSource) as unknown;
}

/** Daily rates from open.er-api.com: free, no key, all our currencies. */
export function openErApi(
  options: { url?: string; fetch?: typeof globalThis.fetch } = {},
): FxRateProvider {
  const url = options.url ?? "https://open.er-api.com/v6/latest/USD";
  const request = options.fetch ?? globalThis.fetch;
  return {
    name: "open-er-api",
    async fetchQuotes() {
      const response = await request(url, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`open-er-api answered ${String(response.status)}`);
      const body = parseExact(await response.text()) as {
        result?: unknown;
        base_code?: unknown;
        time_last_update_unix?: unknown;
        rates?: Record<string, string>;
      };
      const updated = Number(body.time_last_update_unix);
      if (
        body.result !== "success" ||
        body.base_code !== BASE ||
        body.rates === undefined ||
        !Number.isSafeInteger(updated)
      ) {
        throw new Error("open-er-api sent an answer we cannot read");
      }
      return { asOf: new Date(updated * 1000), perDollar: body.rates };
    },
  };
}

/**
 * Saves a provider's current rates. The id comes from the provider, pair and
 * time, so fetching the same quotes again adds nothing. If any currency is
 * missing or malformed, nothing is saved. Returns how many were new.
 */
export async function snapshotRates(pool: Pool, provider: FxRateProvider): Promise<number> {
  const { asOf, perDollar } = await provider.fetchQuotes();
  const rates = QUOTED.map((code) =>
    rateFromDecimal(
      `${provider.name}:${BASE}-${code}:${asOf.toISOString()}`,
      BASE,
      code,
      perDollar[code] ?? "",
    ),
  );
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO fx_rates (id, from_currency, to_currency, numerator, denominator, source, as_of)
       SELECT id, $2, to_currency, numerator, denominator, $5, $6
       FROM unnest($1::text[], $3::text[], $4::bigint[], $7::bigint[])
         AS r (id, to_currency, numerator, denominator)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [
        rates.map((r) => r.id),
        BASE,
        rates.map((r) => r.to),
        rates.map((r) => r.numerator.toString()),
        provider.name,
        asOf,
        rates.map((r) => r.denominator.toString()),
      ],
    );
    const added = new Set(rows.map((row) => row.id));
    for (const rate of rates.filter((r) => added.has(r.id))) {
      await recordAudit(client, {
        ...auditedBy(LEDGER),
        action: "fx_rate.recorded",
        target: { type: "fx_rate", id: rate.id },
        before: null,
        after: { ...rate, source: provider.name, asOf },
      });
    }
    return rows.length;
  });
}

export interface RateSnapshot extends FxRate {
  source: string;
  asOf: Date;
}

interface RateRow {
  id: string;
  from_currency: CurrencyCode;
  to_currency: CurrencyCode;
  numerator: bigint;
  denominator: bigint;
  source: string;
  as_of: Date;
}

const toSnapshot = (row: RateRow): RateSnapshot => ({
  ...fxRate({
    id: row.id,
    from: row.from_currency,
    to: row.to_currency,
    numerator: row.numerator,
    denominator: row.denominator,
  }),
  source: row.source,
  asOf: row.as_of,
});

export async function rateById(db: Queryable, id: string): Promise<RateSnapshot | undefined> {
  const { rows } = await db.query<RateRow>("SELECT * FROM fx_rates WHERE id = $1", [id]);
  return rows[0] && toSnapshot(rows[0]);
}

/** The newest rate between two currencies, in the direction asked for. */
export async function latestRate(
  db: Queryable,
  from: CurrencyCode,
  to: CurrencyCode,
): Promise<RateSnapshot | undefined> {
  const { rows } = await db.query<RateRow>(
    `SELECT * FROM fx_rates
     WHERE (from_currency, to_currency) IN (($1, $2), ($2, $1))
     ORDER BY as_of DESC, created_at DESC LIMIT 1`,
    [from, to],
  );
  if (!rows[0]) return undefined;
  const snapshot = toSnapshot(rows[0]);
  return snapshot.from === from ? snapshot : { ...snapshot, ...inverseRate(snapshot) };
}
