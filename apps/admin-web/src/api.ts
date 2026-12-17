// Talks to the gateway. Types say what the services answer.
import { fromMinor, type CurrencyCode, type Money } from "@uplifta/money";
import { accessToken } from "./auth.ts";
import { ApiError } from "./errors.ts";

export type Country = "KE" | "UG" | "TZ" | "MW" | "BW";

export interface WireMoney {
  amount_minor: string;
  currency: CurrencyCode;
}
export const toMoney = (wire: WireMoney): Money => fromMinor(wire.amount_minor, wire.currency);

export interface Programme {
  programme_id: string;
  name: string;
  country: Country;
  currency: string;
  ready: boolean;
  created_at: string;
}
export interface ProgrammeDetail extends Programme {
  beneficiaries: Partial<Record<string, number>>;
}
export interface Cycle {
  cycle_id: string;
  programme_id: string;
  name: string;
  amount: WireMoney;
  pay_on: string;
}
export interface CycleDetail extends Cycle {
  country: Country;
  payees: number;
  total: WireMoney;
}

export type BatchStatus =
  | "draft"
  | "risk_screened"
  | "approved"
  | "funded"
  | "dispatching"
  | "completed"
  | "partially_failed"
  | "cancelled";
export type TransferStatus =
  | "pending"
  | "held"
  | "cancelled"
  | "funds_reserved"
  | "risk_cleared"
  | "submitted"
  | "accepted_by_rail"
  | "unknown"
  | "confirmed"
  | "failed"
  | "manual_review"
  | "booked"
  | "reserve_released";

export interface Batch {
  batch_id: string;
  programme_id: string;
  cycle_id: string;
  country: Country;
  status: BatchStatus;
  version: number;
  amount: WireMoney;
  pay_on: string;
  created_by: string;
  created_at: string;
  payable: number | null;
  held: number | null;
  skipped: number;
  total: WireMoney | null;
  fund_total: WireMoney | null;
  fx_rate_id: string;
  approvals_needed: number | null;
  approvals: { approver_id: string; approved_at: string }[];
  funding_problem: string | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
}
export interface BatchDetail extends Batch {
  progress: Partial<Record<TransferStatus, number>>;
}
export interface ListedTransfer {
  transfer_id: string;
  beneficiary_id: string;
  rail: string;
  status: TransferStatus;
  held_for: string[] | null;
  reason: string | null;
}
export interface Transfer {
  transfer_id: string;
  batch_id: string;
  programme_id: string;
  country: Country;
  beneficiary_id: string;
  rail: string;
  amount: WireMoney;
  status: TransferStatus;
  reason: string | null;
  booking_problem: string | null;
}
export interface Attempt {
  attempt_id: string;
  number: number;
  reference: string;
  status: "queued" | "submitted" | "accepted_by_rail" | "unknown" | "confirmed" | "failed";
  submitted_at: string | null;
  ended_at: string | null;
  rail_id: string | null;
  failure_code: string | null;
  asks: number;
}
export type Outcome = "paid" | "pay_again" | "not_paid";
export interface Resolution {
  resolution_id: string;
  transfer_id: string;
  outcome: Outcome;
  rail_id: string | null;
  reason: string;
  proposed_by: string;
  proposed_at: string;
  decision: "approved" | "rejected" | null;
  decided_by: string | null;
  decided_at: string | null;
}
export interface TransferDetail extends Transfer {
  attempts: Attempt[];
  resolutions: Resolution[];
}
export type StopKind = "programme" | "country" | "rail";
export interface Stop {
  stop_id: string;
  kind: StopKind;
  subject: string;
  reason: string;
  stopped_by: string;
  stopped_at: string;
}

export interface AuditEvent {
  seq: string;
  event_id: string;
  occurred_at: string;
  producer: string;
  actor: { type: "user" | "service" | "system"; id: string };
  action: string;
  target: { type: string; id: string };
  before_hash: string | null;
  after_hash: string | null;
  reason: string | null;
  prev_hash: string;
  hash: string;
}
export interface Verification {
  status: "intact" | "broken";
  checked_rows: string;
  checked_anchors: number;
  head: { seq: string; hash: string } | null;
  first_break: {
    seq: string;
    event_id: string | null;
    reason: "row_changed" | "row_missing" | "row_replaced" | "anchor_mismatch";
  } | null;
}

export type Side = "debit" | "credit";
export interface Account {
  code: string;
  type: "asset" | "liability" | "equity" | "income" | "expense";
  normal_side: Side;
  balances: WireMoney[];
}
export interface Statement {
  account: string;
  opening_balance: WireMoney;
  closing_balance: WireMoney;
  lines: {
    entry_id: string;
    line_no: number;
    posted_at: string;
    source_type: string;
    source_id: string;
    posting_kind: string;
    side: Side;
    amount: WireMoney;
    balance: WireMoney;
  }[];
  next_cursor: string | null;
}
export interface Entry {
  entry_id: string;
  source_type: string;
  source_id: string;
  posting_kind: string;
  fx_rate_id: string | null;
  posted_at: string;
  lines: { account: string; side: Side; amount: WireMoney }[];
}

async function send(token: string, path: string, change?: { body: object; key: string }) {
  try {
    return await fetch(`/api${path}`, {
      method: change === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${token}`,
        ...(change === undefined
          ? {}
          : { "content-type": "application/json", "idempotency-key": change.key }),
      },
      ...(change === undefined ? {} : { body: JSON.stringify(change.body) }),
    });
  } catch {
    throw new ApiError(0, "offline");
  }
}

async function call<T>(path: string, change?: { body: object; key: string }): Promise<T> {
  const token = await accessToken();
  let response = await send(token, path, change);
  // Refused before anything was done, so it can be sent again with a new token.
  if (response.status === 401) response = await send(await accessToken(token), path, change);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ApiError(response.ok ? 0 : response.status, "unreadable");
  }
  if (response.ok) return body as T;
  throw new ApiError(response.status, (body as { code?: string }).code ?? "unknown");
}

/** A path with its values made safe, and a query without those left out. */
const at = (
  path: string,
  query: Record<string, string | number | null | undefined> = {},
): string => {
  const given = Object.entries(query).filter(
    ([, value]) => value !== undefined && value !== null && value !== "",
  );
  const text = new URLSearchParams(given.map(([name, value]) => [name, String(value)])).toString();
  return text === "" ? path : `${path}?${text}`;
};
const part = encodeURIComponent;

// What makes something new takes an id from the caller, and the id is also the
// request's Idempotency-Key: sent twice, it is still one batch or one stop.
export const api = {
  programmes: async () => (await call<{ programmes: Programme[] }>("/programmes")).programmes,
  programme: (id: string) => call<ProgrammeDetail>(`/programmes/${part(id)}`),
  cycles: async (programme: string) =>
    (await call<{ cycles: Cycle[] }>(`/programmes/${part(programme)}/cycles`)).cycles,
  cycle: (id: string) => call<CycleDetail>(`/cycles/${part(id)}`),

  batches: async (status: BatchStatus | null, limit = 100) =>
    (await call<{ batches: Batch[] }>(at("/payout-batches", { status, limit }))).batches,
  batch: (id: string) => call<BatchDetail>(`/payout-batches/${part(id)}`),
  transfers: (batch: string, after: string | null) =>
    call<{ transfers: ListedTransfer[]; next: string | null }>(
      at(`/payout-batches/${part(batch)}/transfers`, { after, limit: 50 }),
    ),
  createBatch: (cycle: string, key: string) =>
    call<Batch>("/payout-batches", { key, body: { batch_id: key, cycle_id: cycle } }),
  approveBatch: (id: string, version: number, key: string) =>
    call<Batch>(`/payout-batches/${part(id)}/approve`, { key, body: { version } }),
  cancelBatch: (id: string, reason: string, key: string) =>
    call<Batch>(`/payout-batches/${part(id)}/cancel`, { key, body: { reason } }),
  fundBatch: (id: string, key: string) =>
    call<Batch>(`/payout-batches/${part(id)}/fund`, { key, body: {} }),

  transfer: (id: string) => call<TransferDetail>(`/payout-transfers/${part(id)}`),
  reviews: (after: string | null, limit = 50) =>
    call<{ transfers: Transfer[]; next: string | null }>(at("/payout-reviews", { after, limit })),
  propose: (
    transfer: string,
    said: { outcome: Outcome; reason: string; rail_id?: string },
    key: string,
  ) =>
    call<Resolution>(`/payout-transfers/${part(transfer)}/resolutions`, {
      key,
      body: { resolution_id: key, ...said },
    }),
  decide: (resolution: string, decision: "approve" | "reject", key: string) =>
    call<Resolution>(`/payout-resolutions/${part(resolution)}/${decision}`, { key, body: {} }),

  stops: async () => (await call<{ stops: Stop[] }>("/payout-stops")).stops,
  stop: (what: { kind: StopKind; subject: string; reason: string }, key: string) =>
    call<Stop>("/payout-stops", { key, body: { stop_id: key, ...what } }),
  lift: (id: string, reason: string, key: string) =>
    call<Stop>(`/payout-stops/${part(id)}/lift`, { key, body: { reason } }),

  auditEvents: (filter: { target_id: string; actor_id: string }, before: string | null) =>
    call<{ events: AuditEvent[]; next: string | null }>(
      at("/audit/events", { ...filter, before, limit: 50 }),
    ),
  verifyTrail: () => call<Verification>("/audit/verify"),

  accounts: async () => (await call<{ accounts: Account[] }>("/ledger/accounts")).accounts,
  account: (code: string) => call<Account>(`/ledger/accounts/${part(code)}`),
  statement: (code: string, currency: string, cursor: string | null) =>
    call<Statement>(
      at(`/ledger/accounts/${part(code)}/statement`, { currency, cursor, limit: 50 }),
    ),
  entry: (id: string) => call<Entry>(`/ledger/entries/${part(id)}`),
};
