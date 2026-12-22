// Talks to the gateway. The donor's token is here, in memory, and nowhere
// else: not in storage, where any script could find it later (ADR-0008).
import { fromMinor, toMinorString, type CurrencyCode, type Money } from "@uplifta/money";

export type Country = "KE" | "UG" | "TZ" | "MW" | "BW";
export const COUNTRIES: readonly Country[] = ["KE", "UG", "TZ", "MW", "BW"];
export type Restriction =
  | { kind: "unrestricted" }
  | { kind: "country"; country: Country }
  | { kind: "programme"; programme_id: string };
export type Schedule = "one_off" | "monthly";

interface WireMoney {
  amount_minor: string;
  currency: CurrencyCode;
}
interface Card {
  brand: string;
  last4: string;
}
export interface Donation {
  donation_id: string;
  status:
    | "created"
    | "requires_action"
    | "processing"
    | "succeeded"
    | "failed"
    | "canceled"
    | "refund_pending"
    | "refunded"
    | "disputed";
  amount: WireMoney;
  schedule: Schedule;
  restriction: Restriction;
  gateway: string;
  gateway_order: string | null;
  failure_code: string | null;
  card: Card | null;
  receipt_number: string | null;
  mpesa_receipt: string | null;
  monthly_gift_id: string | null;
  created_at: string;
  succeeded_at: string | null;
}
export interface MonthlyGift {
  monthly_gift_id: string;
  status: "active" | "lapsed" | "canceled";
  amount: WireMoney;
  restriction: Restriction;
  card: Card | null;
  started_on: string;
  next_charge_on: string | null;
}
export interface RefundRequest {
  status: "pending_admin_review" | "approved" | "declined";
  cause: "disbursed" | "window_passed" | "method";
  reallocate_to: Restriction | null;
  decision_reason: string | null;
}
export interface RefundOutlook {
  refund: "now" | "review" | "no";
  cause: RefundRequest["cause"] | null;
  until: string | null;
  request: RefundRequest | null;
}
export interface GivingOptions {
  currencies: {
    currency: CurrencyCode;
    min_minor: string;
    max_minor: string;
    name_from_minor: string;
    method: "card" | "mpesa";
    monthly: boolean;
  }[];
  paypal_client_id: string;
}

export const toMoney = (wire: WireMoney): Money => fromMinor(wire.amount_minor, wire.currency);

/** The gateway said no, or could not be reached (`status` 0). */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

let token: string | undefined;
let renewing: Promise<string | undefined> | undefined;

async function send(method: "GET" | "POST", path: string, body?: object, key?: string) {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: {
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(method === "GET" ? {} : { "idempotency-key": key ?? crypto.randomUUID() }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError(0, "offline");
  }
  return response;
}

async function read<T>(response: Response): Promise<T> {
  const text = await response.text();
  let body: unknown;
  try {
    body = text === "" ? undefined : JSON.parse(text);
  } catch {
    throw new ApiError(response.status, "unreadable");
  }
  if (response.ok) return body as T;
  const { code } = (body ?? {}) as { code?: string };
  throw new ApiError(response.status, code ?? "unknown");
}

interface SessionBody {
  token: string;
  email: string;
}

/** The donor's email if they are signed in. Two callers at once share one renewal. */
export function renew(): Promise<string | undefined> {
  renewing ??= (async () => {
    token = undefined;
    const session = await read<SessionBody | undefined>(
      await send("POST", "/sign-in/session/refresh"),
    );
    token = session?.token;
    return session?.email;
  })().finally(() => {
    renewing = undefined;
  });
  return renewing;
}

async function call<T>(method: "GET" | "POST", path: string, body?: object, key?: string) {
  if (renewing !== undefined) await renewing.catch(() => undefined);
  const had = token !== undefined;
  const response = await send(method, path, body, key);
  // The token lasts five minutes. If the session is over too, the page says so.
  if (response.status !== 401 || !had) return read<T>(response);
  if ((await renew()) === undefined) throw new ApiError(401, "signed_out");
  return read<T>(await send(method, path, body, key));
}

export async function signIn(link: string): Promise<string> {
  token = undefined;
  const session = await read<SessionBody>(await send("POST", "/sign-in/session", { link }));
  token = session.token;
  return session.email;
}

export async function signOut(): Promise<void> {
  await read(await send("POST", "/sign-in/session/end"));
  token = undefined;
}

export interface NewGift {
  amount: Money;
  schedule: Schedule;
  restriction: Restriction;
  email: string;
  /** Asked for large gifts only; empty otherwise. */
  name: string;
}

/** The public figures (§10, D46): null where fewer than 10 families would be shown. */
export interface Impact {
  raised: WireMoney;
  delivered: WireMoney | null;
  beneficiaries: number | null;
  countries: number;
  average_days_to_cash: number | null;
  fraud_loss_rate: number | null;
  by_country: {
    country: Country;
    raised: WireMoney;
    beneficiaries: number | null;
    delivered: WireMoney | null;
    average_days_to_cash: number | null;
    fraud_loss_rate: number | null;
  }[];
  smallest_group: number;
  updated_at: string | null;
}

/** Where a donor's own gifts went, by programme: never a family. */
export interface GiftsWent {
  gifts: {
    donation_id: string;
    amount: WireMoney;
    given_at: string;
    programmes: {
      programme_id: string;
      country: Country;
      amount: WireMoney;
      in_dollars: WireMoney;
      programme_delivered_share: number | null;
    }[];
  }[];
  updated_at: string | null;
}

const gift = (id: string) => `/donations/${encodeURIComponent(id)}`;

export const api = {
  givingOptions: () => call<GivingOptions>("GET", "/giving-options"),
  impact: () => call<Impact>("GET", "/insights/impact"),
  whereGiftsWent: () => call<GiftsWent>("GET", "/insights/my-gifts"),
  requestLink: (email: string, next: string) =>
    call<{ sent: true }>("POST", "/sign-in/links", { email, next }),
  /** `key` belongs to this gift: sent twice, it is still one gift. */
  give: ({ amount, schedule, restriction, email, name }: NewGift, key: string) =>
    call<Donation>(
      "POST",
      "/donations",
      {
        amount: { amount_minor: toMinorString(amount), currency: amount.currency },
        schedule,
        restriction,
        ...(email === "" ? {} : { receipt_email: email }),
        ...(name === "" ? {} : { donor_name: name }),
      },
      key,
    ),
  confirm: (id: string, phone?: string) =>
    call<Donation>("POST", `${gift(id)}/confirm`, phone === undefined ? {} : { phone }),
  donation: (id: string) => call<Donation>("GET", gift(id)),
  donations: async () => (await call<{ donations: Donation[] }>("GET", "/donations")).donations,
  monthlyGifts: async () =>
    (await call<{ monthly_gifts: MonthlyGift[] }>("GET", "/monthly-gifts")).monthly_gifts,
  stopMonthly: (id: string) =>
    call<MonthlyGift>("POST", `/monthly-gifts/${encodeURIComponent(id)}/cancel`),
  refundOutlook: (id: string) => call<RefundOutlook>("GET", `${gift(id)}/refund-request`),
  askRefund: (id: string, reallocateTo?: Country) =>
    call<{ donation: Donation; request: RefundRequest | null }>(
      "POST",
      `${gift(id)}/refund-request`,
      reallocateTo === undefined
        ? {}
        : { reallocate_to: { kind: "country", country: reallocateTo } },
    ),
};
