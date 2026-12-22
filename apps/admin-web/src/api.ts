// Talks to the gateway. Types say what the services answer.
import { fromMinor, type CurrencyCode, type Money } from "@uplifta/money";
import { accessToken } from "./auth.ts";
import { ApiError } from "./errors.ts";

export type Country = "KE" | "UG" | "TZ" | "MW" | "BW";

export interface WireMoney {
  amount_minor: string;
  currency: CurrencyCode;
}
/** Insights' staff dashboard (§10, D47): figures only. */
export interface Dashboard {
  programmes: {
    programme_id: string;
    country: Country;
    censused: number;
    enrolled: number;
    verified: number;
    approved: number;
    paid: number;
    received: WireMoney;
    delivered: WireMoney;
    people_paid: number;
    average_days_to_cash: number | null;
    median_days_to_cash: number | null;
  }[];
  rails: {
    rail: string;
    paid: number;
    failed: number;
    pending: number;
    success_rate: number | null;
    reconciled_items: number;
    matched_items: number;
    match_rate: number | null;
    open_recon_cases: number;
    overdue_recon_cases: number;
  }[];
  fraud: {
    country: Country;
    open_cases: number;
    paid: WireMoney;
    lost: WireMoney;
    rate: number | null;
  }[];
  money: {
    by_currency: { currency: string; raised: WireMoney; fees: WireMoney }[];
    received: WireMoney;
    delivered: WireMoney;
    fees_in_dollars: WireMoney;
    cost_per_dollar: number | null;
    fees_without_rate: string[];
  };
  updated_at: string | null;
}

export const toMoney = (wire: WireMoney): Money => fromMinor(wire.amount_minor, wire.currency);

export interface Programme {
  programme_id: string;
  name: string;
  country: Country;
  currency: string;
  template: "standard" | "emergency";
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

// The Registry and Verify modules (PLAN 3.8). No personal data in any of
// these: values come from the vault, one at a time, on a reveal (ADR-0011).
export type PersonStatus =
  | "censused"
  | "enrolled"
  | "verified"
  | "eligible"
  | "approved"
  | "active"
  | "graduated"
  | "rejected"
  | "on_hold"
  | "flagged"
  | "withdrawn";
export interface Person {
  beneficiary_id: string;
  programme_id: string;
  country: Country;
  status: PersonStatus;
  held_from: PersonStatus | null;
  language: string;
  in_census: boolean;
  enrolled_by: string | null;
  enrolled_at: string | null;
  verified_by: string | null;
  registration_code: string | null;
  version: number;
}
export interface PersonDetail extends Person {
  review_reasons: { reason: string; opened_at: string }[];
  payout: {
    instrument_id: string;
    rail: string;
    agent_id: string;
    registered_at: string;
    name_check: string | null;
    name_score: number | null;
  } | null;
}
export interface HistoryLine {
  version: number;
  action: string;
  actor: { type: "user" | "service" | "system"; id: string };
  status: PersonStatus;
  previous_status: PersonStatus | null;
  review_reasons: string[];
  reason: string | null;
  at: string;
}
export interface Tokens {
  full_name: string | null;
  national_id: string | null;
  date_of_birth: string | null;
  enrolled_place: string | null;
  household_place: string | null;
  payout_number: string | null;
  photos: string[];
  consent_evidence: string | null;
}
export type Field = Exclude<keyof Tokens, "photos" | "consent_evidence">;
export interface Duplicate {
  beneficiary_id: string;
  programme_id: string;
  status: PersonStatus;
  why: "same_national_id" | "same_number" | "similar";
  score: number | null;
  found_at: string;
}
export type Decision =
  "hold" | "release" | "reject" | "withdraw" | "approve" | "graduate" | "return";
export interface BackCheck {
  back_check_id: string;
  beneficiary_id: string;
  why: "sample" | "review";
  status: "open" | "confirmed" | "not_confirmed";
  attempts: number;
  version: number;
  created_at: string;
}
export type CallOutcome = "confirmed" | "not_confirmed" | "unreachable";
export interface HeldRecord {
  revision_id: string;
  record_id: string;
  kind: "household" | "enrollment";
  programme_id: string;
  beneficiary_id: string;
  device_id: string;
  officer_id: string;
  base_revision: number;
  current_revision: number;
  hold_reason: "conflict" | "late_correction" | "quarantined" | "refused";
  problem: string | null;
  recorded_at: string;
  received_at: string;
}
export interface Area {
  area_id: string;
  programme_id: string;
  name: string;
  cells: string[];
}
export type Rule =
  | {
      id: string;
      description: string;
      fact: "in_census" | "counted_before_announcement" | "in_target_area";
      is: boolean;
    }
  | {
      id: string;
      description: string;
      fact: "household_members";
      at_least?: number;
      at_most?: number;
    };
export interface RuleSet {
  programme_id: string;
  version: number;
  rules: Rule[];
  reason: string;
  created_by: string;
  created_at: string;
}
export type CaseStatus = "open" | "investigating" | "confirmed" | "closed";
export type CaseDecision = "investigate" | "confirm" | "clear" | "close";
export interface FraudCase {
  case_id: string;
  programme_id: string;
  country: Country;
  subject: { type: "officer" | "beneficiary"; id: string };
  status: CaseStatus;
  fraud: boolean | null;
  score: number;
  signals: { signal: string; score: number; people: number }[];
  people: { beneficiary_id: string; fraud: boolean }[];
  analyst: string | null;
  opened_at: string;
  closed_at: string | null;
  version: number;
}

/** A change carries its Idempotency-Key; a `secret` read has none (ADR-0011). */
type Sent = { body: object; key: string } | { body: object; secret: true };

async function send(token: string, path: string, change?: Sent) {
  try {
    return await fetch(`/api${path}`, {
      method: change === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${token}`,
        ...(change === undefined
          ? {}
          : "key" in change
            ? { "content-type": "application/json", "idempotency-key": change.key }
            : { "content-type": "application/json" }),
      },
      ...(change === undefined ? {} : { body: JSON.stringify(change.body) }),
    });
  } catch {
    throw new ApiError(0, "offline");
  }
}

export type ReconKind =
  | "missing_on_rail"
  | "missing_in_ledger"
  | "amount_mismatch"
  | "duplicate_on_rail"
  | "status_mismatch";
export type ReconStatus = "open" | "taken" | "resolved";
export interface ReconAdjustment {
  adjustment_id: string;
  direction: "loss" | "gain";
  amount: WireMoney;
  reason: string;
  proposed_by: string;
  proposed_at: string;
  status: "proposed" | "approved" | "rejected";
  decided_by: string | null;
  decided_at: string | null;
  decision_reason: string | null;
  entry_id: string | null;
}
export interface ReconCase {
  case_id: string;
  kind: ReconKind;
  rail: string;
  day: string;
  subject: string;
  transfer_id: string | null;
  reference: string | null;
  rail_id: string | null;
  amount: WireMoney;
  expected: WireMoney | null;
  detail: string;
  status: ReconStatus;
  owner: string | null;
  due_at: string;
  opened_at: string;
  taken_at: string | null;
  resolved_at: string | null;
  resolution: "explained" | "adjusted" | null;
  reason: string | null;
  version: number;
  adjustments: ReconAdjustment[];
}
export interface ReconReport {
  since: string;
  rails: { rail: string; days: number; items: number; matched: number }[];
  open: {
    age: "under_1_day" | "1_to_3_days" | "over_3_days";
    kind: ReconKind;
    count: number;
    overdue: number;
  }[];
  at_risk: WireMoney[];
}
export interface DayMatch {
  rail: string;
  day: string;
  items: number;
  matched: number;
  exceptions: number;
  opened: number;
}

export type GrievanceKind =
  "not_received" | "wrong_person" | "money_taken" | "staff_misconduct" | "other";
export type GrievanceStatus = "open" | "taken" | "resolved";
/** What registry-svc lets this person see (D41): `complete` false is its existence only. */
export interface Grievance {
  grievance_id: string;
  number: string;
  channel: "ussd" | "sms";
  country: Country;
  kind: GrievanceKind;
  status: GrievanceStatus;
  beneficiary_id: string | null;
  words_token: string | null;
  holding: boolean;
  owner: string | null;
  resolution: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  filed_at: string;
  version: number;
  complete: boolean;
}

async function call<T>(path: string, change?: Sent): Promise<T> {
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

  reconCases: async (status: ReconStatus | "unresolved") =>
    (await call<{ cases: ReconCase[] }>(at("/recon/cases", { status, limit: 200 }))).cases,
  reconCase: (id: string) => call<ReconCase>(`/recon/cases/${part(id)}`),
  dashboard: () => call<Dashboard>("/insights/dashboard"),
  grievances: async (filter: { status?: GrievanceStatus; beneficiary_id?: string }) =>
    (await call<{ grievances: Grievance[] }>(at("/grievances", filter))).grievances,
  grievance: (id: string) => call<Grievance>(`/grievances/${part(id)}`),
  takeGrievance: (id: string, version: number, key: string) =>
    call<Grievance>(`/grievances/${part(id)}/take`, { key, body: { version } }),
  holdForGrievance: (id: string, said: { version: number; reason: string }, key: string) =>
    call<Grievance>(`/grievances/${part(id)}/hold`, { key, body: said }),
  resolveGrievance: (id: string, said: { version: number; resolution: string }, key: string) =>
    call<Grievance>(`/grievances/${part(id)}/resolve`, { key, body: said }),
  reconReport: () => call<ReconReport>("/recon/report"),
  takeCase: (id: string, version: number, key: string) =>
    call<ReconCase>(`/recon/cases/${part(id)}/take`, { key, body: { version } }),
  explainCase: (id: string, said: { reason: string; version: number }, key: string) =>
    call<ReconCase>(`/recon/cases/${part(id)}/explain`, { key, body: said }),
  proposeAdjustment: (
    id: string,
    said: { direction: "loss" | "gain"; amount: WireMoney; reason: string; version: number },
    key: string,
  ) => call<ReconCase>(`/recon/cases/${part(id)}/adjustments`, { key, body: said }),
  decideAdjustment: (
    id: string,
    said: { decision: "approve" | "reject"; reason: string },
    key: string,
  ) => call<ReconCase>(`/recon/adjustments/${part(id)}/decisions`, { key, body: said }),
  matchDay: (rail: string, day: string, key: string) =>
    call<DayMatch>(`/recon/days/${part(rail)}/${part(day)}/match`, { key, body: {} }),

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

  people: (programme: string, status: PersonStatus | null, after: string | null) =>
    call<{ beneficiaries: Person[]; next: string | null }>(
      at(`/programmes/${part(programme)}/beneficiaries`, { status, after, limit: 50 }),
    ),
  person: (id: string) => call<PersonDetail>(`/beneficiaries/${part(id)}`),
  history: async (id: string) =>
    (await call<{ history: HistoryLine[] }>(`/beneficiaries/${part(id)}/history`)).history,
  tokens: (id: string) => call<Tokens>(`/beneficiaries/${part(id)}/tokens`),
  duplicates: (id: string) =>
    call<{ looked: boolean; duplicates: Duplicate[] }>(`/beneficiaries/${part(id)}/duplicates`),
  search: async (country: Country, kind: "national_id" | "phone", value: string) =>
    (
      await call<{ beneficiaries: Person[] }>("/beneficiaries/search", {
        secret: true,
        body: { country, kind, value },
      })
    ).beneficiaries,
  /** The value, straight from the vault, and on its audit trail with the reason. */
  reveal: (token: string, reason: string) =>
    call<{ kind: string; value: string }>(`/vault/tokens/${part(token)}/detokenise`, {
      secret: true,
      body: { reason },
    }),
  readFile: (token: string, reason: string) =>
    call<{ kind: string; content_type: string; data: string }>(`/vault/files/${part(token)}/read`, {
      secret: true,
      body: { reason },
    }),
  decideAbout: (
    id: string,
    said: { decision: Decision; version: number; reason: string },
    key: string,
  ) => call<Person>(`/beneficiaries/${part(id)}/decisions`, { key, body: said }),
  verifyPerson: (id: string, said: { national_id: string; version: number }, key: string) =>
    call<Person>(`/beneficiaries/${part(id)}/verify`, { key, body: said }),
  verifications: (programme: string, after: string | null) =>
    call<{ beneficiaries: Person[]; next: string | null }>(
      at(`/programmes/${part(programme)}/verifications`, { after, limit: 50 }),
    ),
  backChecks: async (programme: string) =>
    (await call<{ back_checks: BackCheck[] }>(`/programmes/${part(programme)}/back-checks`))
      .back_checks,
  callResult: (
    id: string,
    said: { outcome: CallOutcome; version: number; reason: string },
    key: string,
  ) => call<BackCheck>(`/back-checks/${part(id)}/results`, { key, body: said }),
  held: async (programme: string) =>
    (await call<{ held: HeldRecord[] }>(`/programmes/${part(programme)}/held`)).held,
  decideHeld: (id: string, said: { decision: "apply" | "discard"; reason: string }, key: string) =>
    call<{ outcome: string }>(`/held/${part(id)}/decisions`, { key, body: said }),
  cases: async (status: CaseStatus | null) =>
    (await call<{ cases: FraudCase[] }>(at("/risk/cases", { status, limit: 100 }))).cases,
  fraudCase: (id: string) => call<FraudCase>(`/risk/cases/${part(id)}`),
  decideCase: (
    id: string,
    said: { decision: CaseDecision; version: number; reason: string; beneficiary_ids: string[] },
    key: string,
  ) => call<FraudCase>(`/risk/cases/${part(id)}/decisions`, { key, body: said }),

  areas: async (programme: string) =>
    (await call<{ areas: Area[] }>(`/programmes/${part(programme)}/areas`)).areas,
  addArea: (programme: string, area: { name: string; cells: string[] }, key: string) =>
    call<Area>(`/programmes/${part(programme)}/areas`, {
      key,
      body: { area_id: key, ...area },
    }),
  ruleSets: async (programme: string) =>
    (await call<{ rule_sets: RuleSet[] }>(`/programmes/${part(programme)}/rule-sets`)).rule_sets,
  changeRules: (
    programme: string,
    said: { version: number; rules: Rule[]; reason: string },
    key: string,
  ) => call<RuleSet>(`/programmes/${part(programme)}/rule-sets`, { key, body: said }),
  createProgramme: (
    said: { name: string; country: Country; template: "standard" | "emergency" },
    key: string,
  ) => call<Programme>("/programmes", { key, body: { programme_id: key, ...said } }),
};
