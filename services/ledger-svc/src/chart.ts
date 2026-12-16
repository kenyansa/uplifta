// The chart of accounts (LED-2): which accounts exist, of what type, in which
// currencies. An account is opened once and never changed afterwards.
import { recordAudit } from "@uplifta/audit-client";
import { withTransaction, type Pool, type Queryable } from "@uplifta/db";
import { CURRENCY_CODES, DONOR_CURRENCIES, type CurrencyCode } from "@uplifta/money";
import { auditedBy, type Actor } from "./audit.ts";

/** Programme funds are held in the reporting currency (§2.1). */
export const FUND_CURRENCY: CurrencyCode = "USD";

export const FX_CLEARING = "fx_clearing";
export const FX_ROUNDING = "fx_rounding";
export const FX_GAIN_LOSS = "fx_gain_loss";

export const programmeFund = (programmeId: string) => `programme_fund:${programmeId}`;
export const payoutReserved = (programmeId: string) => `payout_reserved:${programmeId}`;
export const railFloat = (rail: string, currency: CurrencyCode) => `rail_float:${rail}:${currency}`;

export const gatewayReceivable = (currency: CurrencyCode) => `gateway_receivable:${currency}`;
export const unallocatedDonations = (currency: CurrencyCode) => `unallocated_donations:${currency}`;
export const processingFees = (currency: CurrencyCode) => `processing_fees:${currency}`;
export const refundClearing = (currency: CurrencyCode) => `refund_clearing:${currency}`;
export const generalReserve = (currency: CurrencyCode) => `general_reserve:${currency}`;
export const feeAdjustments = (currency: CurrencyCode) => `fee_adjustments:${currency}`;

/** The rails of §8.4, each with the currency it pays in. */
export const RAILS: Readonly<Record<string, CurrencyCode>> = {
  "mpesa-ke": "KES",
  "airtel-ke": "KES",
  "bank-ke": "KES",
  "mtn-ug": "UGX",
  "airtel-ug": "UGX",
  "mpesa-tz": "TZS",
  "airtel-tz": "TZS",
  "airtel-mw": "MWK",
  "mpamba-mw": "MWK",
  "orange-bw": "BWP",
  "bank-bw": "BWP",
};

export interface AccountSpec {
  code: string;
  type: "asset" | "liability" | "equity" | "income" | "expense";
  /** Only for accounts that hold no money of their own. Funds and floats never go below zero (LED-6). */
  mayOverdraw: boolean;
  currencies: readonly CurrencyCode[];
}

const perCurrency = (
  name: string,
  type: AccountSpec["type"],
  currencies: readonly CurrencyCode[],
  mayOverdraw = false,
): AccountSpec[] =>
  currencies.map((c) => ({ code: `${name}:${c}`, type, mayOverdraw, currencies: [c] }));

/** Every account that does not belong to a programme. */
export const CHART: readonly AccountSpec[] = [
  // What a gateway owes us. Below zero when a refund comes after it paid out.
  ...perCurrency("gateway_receivable", "asset", DONOR_CURRENCIES, true),
  ...perCurrency("bank_cash", "asset", DONOR_CURRENCIES),
  ...perCurrency("unallocated_donations", "liability", DONOR_CURRENCIES),
  // Set aside for refunds the gateway has not made yet (ADR-0007).
  ...perCurrency("refund_clearing", "liability", DONOR_CURRENCIES),
  // Our own money, not a donor's: it pays back gifts that beneficiaries already have.
  ...perCurrency("general_reserve", "equity", DONOR_CURRENCIES),
  // Gateway fees lost on gifts that went back.
  ...perCurrency("fee_adjustments", "expense", DONOR_CURRENCIES, true),
  // Gateway fees in donor currencies, rail fees in payout currencies.
  ...perCurrency("processing_fees", "expense", CURRENCY_CODES, true),
  ...Object.entries(RAILS).map(([rail, currency]): AccountSpec => ({
    code: railFloat(rail, currency),
    type: "asset",
    mayOverdraw: false,
    currencies: [currency],
  })),
  // One side of every conversion each; their balances may have either sign.
  { code: FX_CLEARING, type: "equity", mayOverdraw: true, currencies: CURRENCY_CODES },
  { code: FX_GAIN_LOSS, type: "income", mayOverdraw: true, currencies: CURRENCY_CODES },
  { code: FX_ROUNDING, type: "income", mayOverdraw: true, currencies: CURRENCY_CODES },
];

/** A programme's two accounts: its fund, and the part reserved for payouts (LED-5). */
export const programmeAccounts = (programmeId: string): AccountSpec[] =>
  [programmeFund(programmeId), payoutReserved(programmeId)].map((code) => ({
    code,
    type: "liability",
    mayOverdraw: false,
    currencies: [FUND_CURRENCY],
  }));

/** Opens accounts that are not open yet. Safe to repeat, and for replicas starting together. */
export const openAccounts = (
  pool: Pool,
  specs: readonly AccountSpec[],
  actor: Actor,
): Promise<void> => withTransaction(pool, (client) => openAccountsIn(client, specs, actor));

/** The same, inside the caller's transaction. */
export async function openAccountsIn(
  client: Queryable,
  specs: readonly AccountSpec[],
  actor: Actor,
): Promise<void> {
  const open = specs.flatMap((s) =>
    s.currencies.map((currency) => ({ code: s.code, currency, mayOverdraw: s.mayOverdraw })),
  );
  const { rows } = await client.query<{ code: string }>(
    `INSERT INTO accounts (code, type, may_overdraw)
     SELECT * FROM unnest($1::text[], $2::text[], $3::boolean[])
     ON CONFLICT DO NOTHING
     RETURNING code`,
    [specs.map((s) => s.code), specs.map((s) => s.type), specs.map((s) => s.mayOverdraw)],
  );
  await client.query(
    `INSERT INTO account_balances (account_code, currency, may_overdraw)
     SELECT * FROM unnest($1::text[], $2::text[], $3::boolean[])
     ON CONFLICT DO NOTHING`,
    [open.map((o) => o.code), open.map((o) => o.currency), open.map((o) => o.mayOverdraw)],
  );
  const opened = new Set(rows.map((row) => row.code));
  for (const spec of specs.filter((s) => opened.has(s.code))) {
    await recordAudit(client, {
      ...auditedBy(actor),
      action: "ledger_account.opened",
      target: { type: "ledger_account", id: spec.code },
      before: null,
      after: spec,
    });
  }
}
