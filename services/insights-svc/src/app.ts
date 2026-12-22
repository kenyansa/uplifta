import { STAFF_ROLES, type Access, type Authenticate } from "@uplifta/auth";
import { RAILS, moneyWire, type Rail } from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { money, sum, type Money } from "@uplifta/money";
import { createApp, principalOf, type App } from "@uplifta/service";
import { z } from "zod";
import {
  FUND,
  byCurrency,
  feesInDollars,
  fraud,
  funnel,
  ratio,
  lastEventAt,
  programmeMoney,
  publicImpact,
  railSuccess,
  recon,
  timeToCash,
  type Scope,
} from "./figures.ts";
import { giftsOf, type Donors } from "./gifts.ts";

export interface Dependencies {
  version: string;
  logger: Logger;
  pool: Pool;
  authenticate: Authenticate;
  donors: Donors;
  /** For tests; the reconciliation window ends now. */
  now?: () => Date;
}

/** Figures only, no personal data and nothing to change: every staff role (D47). */
const STAFF: Access = { users: [...STAFF_ROLES] };
const DONORS: Access = { users: ["donor"] };
/** The ledger's own lines, summed, for checking against its balances (PLAN 4.4). */
const BOOKS: Access = { users: ["finance_maker", "finance_approver", "auditor"] };
/** The match rate looks back this far. */
const RECON_DAYS = 30;

const rate = z.number().min(0).max(1).nullable();
const days = z.number().min(0).nullable();
const when = z.iso.datetime().nullable();

const impactBody = z.object({
  raised: moneyWire,
  delivered: moneyWire.nullable(),
  beneficiaries: z.number().int().nullable(),
  countries: z.number().int(),
  average_days_to_cash: days,
  fraud_loss_rate: rate,
  by_country: z.array(
    z.object({
      country: z.string(),
      raised: moneyWire,
      beneficiaries: z.number().int().nullable(),
      delivered: moneyWire.nullable(),
      average_days_to_cash: days,
      fraud_loss_rate: rate,
    }),
  ),
  /** Fewer than this many families are never shown (D46). */
  smallest_group: z.literal(10),
  updated_at: when,
});

const dashboardBody = z.object({
  programmes: z.array(
    z.object({
      programme_id: z.string(),
      country: z.string(),
      censused: z.number().int(),
      enrolled: z.number().int(),
      verified: z.number().int(),
      approved: z.number().int(),
      paid: z.number().int(),
      received: moneyWire,
      delivered: moneyWire,
      people_paid: z.number().int(),
      average_days_to_cash: days,
      median_days_to_cash: days,
    }),
  ),
  rails: z.array(
    z.object({
      rail: z.string(),
      paid: z.number().int(),
      failed: z.number().int(),
      pending: z.number().int(),
      success_rate: rate,
      reconciled_items: z.number().int(),
      matched_items: z.number().int(),
      match_rate: rate,
      open_recon_cases: z.number().int(),
      overdue_recon_cases: z.number().int(),
    }),
  ),
  fraud: z.array(
    z.object({
      country: z.string(),
      open_cases: z.number().int(),
      paid: moneyWire,
      lost: moneyWire,
      rate,
    }),
  ),
  money: z.object({
    by_currency: z.array(z.object({ currency: z.string(), raised: moneyWire, fees: moneyWire })),
    received: moneyWire,
    delivered: moneyWire,
    fees_in_dollars: moneyWire,
    /** Fees of a dollar delivered: null until something has been delivered. */
    cost_per_dollar: z.number().min(0).nullable(),
    fees_without_rate: z.array(z.string()),
  }),
  updated_at: when,
});

const giftsBody = z.object({
  gifts: z.array(
    z.object({
      donation_id: z.string(),
      amount: moneyWire,
      given_at: z.iso.datetime(),
      /** The rest is not in a programme yet. */
      programmes: z.array(
        z.object({
          programme_id: z.string(),
          country: z.string(),
          amount: moneyWire,
          in_dollars: moneyWire,
          /** Of everything the programme received, the part already paid to families. */
          programme_delivered_share: rate,
        }),
      ),
    }),
  ),
  updated_at: when,
});

const flowsBody = z.object({
  accounts: z.array(
    z.object({
      account_code: z.string(),
      currency: z.string(),
      debits: z.string(),
      credits: z.string(),
    }),
  ),
});

const iso = (at: Date | null) => (at === null ? null : at.toISOString());

export function buildApp({
  version,
  logger,
  pool,
  authenticate,
  donors,
  now = () => new Date(),
}: Dependencies): App {
  const app = createApp({
    service: "insights-svc",
    version,
    logger,
    authenticate,
    checks: { postgres: () => pool.query("SELECT 1") },
  });

  app.get(
    "/impact",
    { config: { access: "public" }, schema: { response: { 200: impactBody } } },
    async () => {
      const impact = await publicImpact(pool);
      return {
        raised: impact.raised,
        delivered: impact.delivered,
        beneficiaries: impact.beneficiaries,
        countries: impact.countries,
        average_days_to_cash: impact.averageDaysToCash,
        fraud_loss_rate: impact.fraudLossRate,
        by_country: impact.byCountry.map((c) => ({
          country: c.country,
          raised: c.raised,
          beneficiaries: c.beneficiaries,
          delivered: c.delivered,
          average_days_to_cash: c.averageDaysToCash,
          fraud_loss_rate: c.fraudLossRate,
        })),
        smallest_group: 10 as const,
        updated_at: iso(impact.updatedAt),
      };
    },
  );

  app.get(
    "/dashboard",
    { config: { access: STAFF }, schema: { response: { 200: dashboardBody } } },
    async (request) => {
      const principal = principalOf(request);
      const scope: Scope =
        principal.type === "user"
          ? { countries: principal.countries, programmes: principal.programmes }
          : { countries: [], programmes: [] };
      const inScope = (country: string) =>
        scope.countries.includes("*") || scope.countries.includes(country);

      const [stages, money, times, rails, losses] = [
        await funnel(pool, scope),
        await programmeMoney(pool, scope),
        await timeToCash(pool, "programme", scope),
        await railSuccess(pool, scope),
        await fraud(pool, scope),
      ];
      const since = new Date(now().getTime() - RECON_DAYS * 86_400_000).toISOString().slice(0, 10);
      const matches = (await recon(pool, since, now())).filter((r) =>
        inScope(RAILS[r.rail as Rail].country),
      );
      const currencies = await byCurrency(pool);
      const fees = await feesInDollars(pool, currencies);

      const ids = [
        ...new Set([...money.map((m) => m.programmeId), ...stages.map((s) => s.programmeId)]),
      ];
      const programmes = ids.map((id) => {
        const stage = stages.find((s) => s.programmeId === id);
        const cash = money.find((m) => m.programmeId === id);
        const time = times.find((t) => t.key === id);
        return {
          programme_id: id,
          country: cash?.country ?? stage?.country ?? "",
          censused: stage?.censused ?? 0,
          enrolled: stage?.enrolled ?? 0,
          verified: stage?.verified ?? 0,
          approved: stage?.approved ?? 0,
          paid: stage?.paid ?? 0,
          received: cash?.received ?? zeroDollars,
          delivered: cash?.delivered ?? zeroDollars,
          people_paid: time?.people ?? 0,
          average_days_to_cash: time?.averageDays ?? null,
          median_days_to_cash: time?.medianDays ?? null,
        };
      });
      const railNames = [...new Set([...rails.map((r) => r.rail), ...matches.map((m) => m.rail)])];
      const delivered = sumDollars(money.map((m) => m.delivered));
      return {
        programmes,
        rails: railNames.sort().map((rail) => {
          const paid = rails.find((r) => r.rail === rail);
          const matched = matches.find((m) => m.rail === rail);
          return {
            rail,
            paid: paid?.paid ?? 0,
            failed: paid?.failed ?? 0,
            pending: paid?.pending ?? 0,
            success_rate: paid?.successRate ?? null,
            reconciled_items: matched?.items ?? 0,
            matched_items: matched?.matched ?? 0,
            match_rate: matched?.matchRate ?? null,
            open_recon_cases: matched?.openCases ?? 0,
            overdue_recon_cases: matched?.overdueCases ?? 0,
          };
        }),
        fraud: losses.map((f) => ({
          country: f.key,
          open_cases: f.openCases,
          paid: f.paid,
          lost: f.lost,
          rate: f.rate,
        })),
        money: {
          by_currency: currencies,
          received: sumDollars(money.map((m) => m.received)),
          delivered,
          fees_in_dollars: fees.total,
          cost_per_dollar: ratio(fees.total.amount, delivered.amount),
          fees_without_rate: fees.withoutRate,
        },
        updated_at: iso(await lastEventAt(pool)),
      };
    },
  );

  app.get(
    "/my-gifts",
    { config: { access: DONORS }, schema: { response: { 200: giftsBody } } },
    async (request) => {
      const donorId = await donors.idOf(principalOf(request).id);
      return {
        gifts: donorId === null ? [] : await giftsOf(pool, donorId),
        updated_at: iso(await lastEventAt(pool)),
      };
    },
  );

  app.get(
    "/ledger-flows",
    { config: { access: BOOKS }, schema: { response: { 200: flowsBody } } },
    async () => {
      const { rows } = await pool.query<{
        account_code: string;
        currency: string;
        debits: string;
        credits: string;
      }>(
        `SELECT account_code, currency, sum(debits)::text AS debits, sum(credits)::text AS credits
           FROM ledger_flows GROUP BY account_code, currency ORDER BY account_code, currency`,
      );
      return { accounts: rows };
    },
  );

  return app;
}

const zeroDollars = money(0n, FUND);
const sumDollars = (all: readonly Money[]) => sum(all, FUND);
