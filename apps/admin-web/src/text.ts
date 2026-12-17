// Every word Admin says, in one place, so that it can be translated (§11.4).
import type { Tone } from "@uplifta/ui";
import type {
  Account,
  Attempt,
  BatchStatus,
  Country,
  Outcome,
  StopKind,
  TransferStatus,
  Verification,
} from "./api.ts";
import { ApiError } from "./errors.ts";
import type { Module, PageLink } from "./modules.ts";

const LOCALE = "en-GB";

export const COUNTRY_NAMES: Record<Country, string> = {
  KE: "Kenya",
  UG: "Uganda",
  TZ: "Tanzania",
  MW: "Malawi",
  BW: "Botswana",
};

export const ROLE_NAMES: Record<string, string> = {
  field_officer: "Field officer",
  verifier: "Verifier",
  programme_manager: "Programme manager",
  finance_maker: "Finance (prepares)",
  finance_approver: "Finance (approves)",
  risk_analyst: "Risk analyst",
  auditor: "Auditor",
  admin: "Administrator",
};

export const RAIL_NAMES: Record<string, { name: string; country: Country }> = {
  "mpesa-ke": { name: "M-Pesa Kenya", country: "KE" },
  "airtel-ke": { name: "Airtel Money Kenya", country: "KE" },
  "bank-ke": { name: "Bank, Kenya", country: "KE" },
  "mtn-ug": { name: "MTN Mobile Money Uganda", country: "UG" },
  "airtel-ug": { name: "Airtel Money Uganda", country: "UG" },
  "mpesa-tz": { name: "M-Pesa Tanzania", country: "TZ" },
  "airtel-tz": { name: "Airtel Money Tanzania", country: "TZ" },
  "airtel-mw": { name: "Airtel Money Malawi", country: "MW" },
  "mpamba-mw": { name: "TNM Mpamba", country: "MW" },
  "orange-bw": { name: "Orange Money Botswana", country: "BW" },
  "bank-bw": { name: "Bank, Botswana", country: "BW" },
};
export const railName = (rail: string): string => RAIL_NAMES[rail]?.name ?? rail;

export const BATCH_STATUS: Record<BatchStatus, { tone: Tone; label: string }> = {
  draft: { tone: "progress", label: "Being put together" },
  risk_screened: { tone: "attention", label: "Waiting for approval" },
  approved: { tone: "progress", label: "Approved" },
  funded: { tone: "progress", label: "Funded" },
  dispatching: { tone: "progress", label: "Being paid" },
  completed: { tone: "success", label: "Completed" },
  partially_failed: { tone: "danger", label: "Completed, some not paid" },
  cancelled: { tone: "neutral", label: "Cancelled" },
};

export const TRANSFER_STATUS: Record<TransferStatus, { tone: Tone; label: string }> = {
  pending: { tone: "neutral", label: "Not sent yet" },
  held: { tone: "attention", label: "Held by a risk rule" },
  cancelled: { tone: "neutral", label: "Cancelled" },
  funds_reserved: { tone: "progress", label: "In the queue" },
  risk_cleared: { tone: "progress", label: "Checked, about to be sent" },
  submitted: { tone: "progress", label: "Sent" },
  accepted_by_rail: { tone: "progress", label: "With the provider" },
  unknown: { tone: "attention", label: "Outcome unknown, asking" },
  confirmed: { tone: "success", label: "Paid" },
  booked: { tone: "success", label: "Paid and booked" },
  failed: { tone: "danger", label: "Failed" },
  manual_review: { tone: "attention", label: "Needs a person" },
  reserve_released: { tone: "danger", label: "Not paid, money returned" },
};

export const ATTEMPT_STATUS: Record<Attempt["status"], { tone: Tone; label: string }> = {
  queued: { tone: "neutral", label: "In the queue" },
  submitted: { tone: "progress", label: "Sent" },
  accepted_by_rail: { tone: "progress", label: "With the provider" },
  unknown: { tone: "attention", label: "Outcome unknown" },
  confirmed: { tone: "success", label: "Paid" },
  failed: { tone: "danger", label: "Failed" },
};

export const OUTCOMES: Record<Outcome, { label: string; hint: string }> = {
  paid: { label: "It was paid", hint: "The provider's portal or statement shows it." },
  pay_again: { label: "Not paid: pay again", hint: "A new attempt is made, with a new reference." },
  not_paid: {
    label: "Not paid: give it up",
    hint: "The money goes back to the programme's fund.",
  },
};

export const ACCOUNT_TYPES: Record<Account["type"], string> = {
  asset: "Asset",
  liability: "Liability",
  equity: "Equity",
  income: "Income",
  expense: "Expense",
};

const MODULE_NAMES: Record<Module["id"], string> = {
  programmes: "Programmes",
  registry: "Registry",
  verify: "Verify",
  pay: "Pay",
  insights: "Insights",
  trace: "Trace",
  admin: "Admin",
};
const PAGE_NAMES: Record<PageLink["id"], { name: string; about: string }> = {
  programmes: { name: "Programmes", about: "Where money goes, to how many people, and when." },
  batches: { name: "Payout batches", about: "Prepare, approve and follow payments." },
  reviews: { name: "Needs a person", about: "Payments whose outcome somebody has to find out." },
  stops: { name: "Kill switches", about: "Stop new payments at once." },
  trail: { name: "Audit trail", about: "Who did what, when and why, and proof it is untouched." },
  ledger: { name: "Ledger", about: "Every account, and every entry behind its balance." },
  registry: { name: "Registry", about: "People, their households and their records." },
  verify: { name: "Verify", about: "Checks by a second person, duplicates and fraud cases." },
  insights: { name: "Insights", about: "How programmes are doing." },
  settings: { name: "Settings", about: "Users, organisation and configuration." },
};

const VERIFY_BREAKS: Record<NonNullable<Verification["first_break"]>["reason"], string> = {
  row_changed: "The row was changed after it was written.",
  row_missing: "The row is gone.",
  row_replaced: "The row was replaced by another one.",
  anchor_mismatch: "The trail was rewritten up to this row: it no longer fits the saved copy.",
};

export const text = {
  demo: "This is a demonstration. No real money moves, and no real people are shown.",
  skip: "Skip to the content",
  loading: "One moment…",
  tryAgain: "Try again",
  back: "Back",
  you: "You",
  none: "–",
  modules: MODULE_NAMES,
  pages: PAGE_NAMES,
  nav: { label: "Modules", home: "Overview", later: "Later", signOut: "Sign out" },
  pager: {
    label: "Pages",
    previous: "Previous",
    next: "Next",
    page: (n: number) => `Page ${String(n)}`,
  },
  signIn: {
    title: "Sign in to Uplifta Admin",
    lead: "For staff. You need your password and the code from your authenticator app.",
    button: "Sign in",
    ended: "Your session has ended. Sign in to go on where you were.",
    failed: "The sign-in did not work. Please try again.",
    noRole: "You are signed in, but have no staff role. Ask an administrator for one.",
  },
  errors: {
    offline: "We could not reach Uplifta. Check your connection. Trying again is safe.",
    busy: "Too many requests at once. Wait a moment and try again.",
    unclear: "We got no clear answer. Trying again is safe: nothing is done twice.",
    signedOut: "Your session has ended. Sign in again.",
    forbidden: "Your role does not allow this.",
    notFound: "We could not find this.",
    other: "Something went wrong on our side. Try again in a moment.",
    codes: {
      own_batch: "You made this batch, so somebody else must approve it.",
      admins_cannot_approve: "Administrators cannot approve payments.",
      batch_changed: "The batch has changed. Look at it again before you approve it.",
      not_waiting_for_approval: "This batch is no longer waiting for approval.",
      not_waiting_for_funds: "This batch is no longer waiting for money.",
      too_late: "The batch has its money, or is getting it now, so it cannot be cancelled.",
      amount_too_small: "Each payment must be worth at least a cent.",
      out_of_scope: "You do not work in this country or programme.",
      proposer_cannot_approve: "You proposed this, so somebody else must approve it.",
      already_decided: "Somebody has decided this already.",
      not_in_review: "This payment no longer needs a person.",
      already_paid: "The provider gave this payment an id, so it was paid.",
      other_rail_id: "The provider told us another id for this payment.",
      rail_id_taken: "That id belongs to another person's payment.",
      resolution_waiting: "Somebody has proposed something already.",
      stop_conflict: "This stop was lifted meanwhile. Look at the list and try again.",
    } as Record<string, string>,
  },
  home: {
    title: "Overview",
    toApprove: "Batches waiting for approval",
    toReview: "Payments that need a person",
    open: "Open",
    modules: "Your modules",
  },
  notYours: {
    title: "Not a page for your role",
    body: "Ask a colleague with the right role, or an administrator if you should have it.",
  },
  later: "This module is not built yet. It comes with a later phase of the project.",
  notFound: { title: "There is no such page", home: "To the overview" },
  programmes: {
    title: "Programmes",
    lead: "Each programme has its own fund. Payments are made in cycles.",
    table: "Programmes you work on",
    empty: "No programmes yet",
    emptyHint: "None, or none in the countries you work in.",
    name: "Programme",
    country: "Country",
    currency: "Pays in",
    state: "Accounts",
    ready: "Open",
    notReady: "Being opened",
    fund: "In its fund",
    reserved: "Reserved for payouts",
    people: "People by status",
    noPeople: "Nobody is registered yet.",
    cycles: "Payment cycles",
    noCycles: "No cycles yet",
    cycle: "Cycle",
    each: "Each person gets",
    payOn: "Planned for",
    newBatch: "New batch",
    since: "Started",
  },
  batches: {
    title: "Payout batches",
    lead: "One person prepares a batch, somebody else approves it. Only then does money move.",
    table: "Batches, the latest first",
    empty: "No batches here",
    emptyHint: "None yet, or none with this status.",
    filter: "Status",
    all: "All",
    batch: "Batch",
    name: (id: string) => `Batch ${id}`,
    programme: "Programme",
    status: "Status",
    people: "People",
    total: "Total",
    fundTotal: "From the fund",
    maker: "Prepared by",
    made: "Prepared",
    new: "New batch",
  },
  newBatch: {
    title: "New payout batch",
    lead: "Everybody approved for the cycle, and not yet in another batch of it, is included.",
    programme: "Programme",
    cycle: "Cycle",
    choose: "Choose…",
    noCycles: "This programme has no payment cycles yet.",
    preview: "As of now",
    people: "People to pay",
    each: "Each gets",
    total: "In all",
    button: "Prepare batch",
    nobody: "Nobody is approved for this cycle, so there is nothing to pay.",
  },
  batch: {
    steps: {
      draft: "Prepared",
      risk_screened: "Screened",
      approved: "Approved",
      funded: "Funded",
      dispatching: "Being paid",
      completed: "Completed",
    },
    way: "How far it is",
    details: "Details",
    programme: "Programme",
    cycle: "Cycle",
    planned: "Planned for",
    each: "Each person gets",
    payable: "People to pay",
    held: "Held by a risk rule",
    skipped: "In another batch of this cycle",
    total: "Total",
    fundTotal: "From the programme's fund",
    rate: "Exchange rate",
    maker: "Prepared by",
    approvals: "Approvals",
    of: (given: string, needed: string) => `${given} of ${needed}`,
    cancelled: "Cancelled by",
    reason: "Reason",
    next: "What happens next",
    ended: "How it ended",
    screening: "The batch is being put together and checked by the risk rules.",
    approve: "Approve batch",
    approveLead: (people: string, total: string, fund: string) =>
      `You approve paying ${people} people ${total} in all, ${fund} from the programme's fund.`,
    own: "You prepared this batch, so somebody else must approve it.",
    approved: "You have approved this batch. Another approver has to as well.",
    waiting: "Somebody from finance who approves payments has to look at it.",
    funding: "The ledger is setting the money aside.",
    noFunds: "The programme's fund does not hold enough for this batch.",
    fundingRefused: "The ledger would not set the money aside.",
    askAgain: "Ask the ledger again",
    sending: "Payments are going out. This page follows them by itself.",
    done: "Every payment was made and booked.",
    partly: "Some people were not paid. Their money is back in the programme's fund.",
    wasCancelled: "Nobody was paid. The people in it can be in another batch of the cycle.",
    cancel: "Cancel batch",
    cancelReason: "Why is it cancelled?",
    progress: "Payments",
    paid: (paid: string, all: string) => `${paid} of ${all} paid`,
    groups: {
      paid: "Paid",
      moving: "On their way",
      waiting: "Not sent yet",
      person: "Need a person",
      failed: "Failed or not paid",
      held: "Held",
      cancelled: "Cancelled",
    },
    transfers: "Payments in this batch",
    noTransfers: "No payments yet",
    noTransfersHint: "They appear while the batch is put together.",
    payment: "Payment",
    beneficiary: "Beneficiary",
    rail: "Paid through",
    status: "Status",
    why: "Why",
  },
  transfer: {
    name: (id: string) => `Payment ${id}`,
    details: "Details",
    batch: "Batch",
    beneficiary: "Beneficiary",
    amount: "Amount",
    rail: "Paid through",
    reason: "Why",
    booking: "Not booked, because",
    attempts: "Every attempt",
    attemptsNone: "Nothing has been sent yet",
    number: "No.",
    reference: "Our reference at the provider",
    sent: "Sent",
    ended: "Ended",
    railId: "The provider's id",
    failure: "Reason",
    asks: "Times asked",
    status: "Status",
    review: "What happened to this payment?",
    reviewLead:
      "Look for our reference in the provider's portal or statement. Somebody else has to agree before anything is done.",
    outcome: "What you found",
    railIdHint: "From the provider's portal or statement.",
    how: "How do you know?",
    propose: "Propose",
    proposals: "What people said",
    waiting: "Waiting for a second person",
    approved: "Approved",
    rejected: "Turned down",
    agree: "Agree",
    reject: "Turn down",
    own: "You proposed this, so somebody else must agree.",
    proposedBy: "Proposed by",
    decidedBy: "Decided by",
  },
  reviews: {
    title: "Payments that need a person",
    lead: "The provider could not say what became of these, or gave an odd answer. They are never paid again by themselves.",
    table: "The oldest first",
    empty: "Nothing to review",
    emptyHint: "Every payment has a clear outcome, or is still on its way.",
  },
  stops: {
    title: "Kill switches",
    lead: "A stop holds back every payment that has not been sent. What a provider already has goes on to its end.",
    table: "Stopped now",
    empty: "Nothing is stopped",
    emptyHint: "Payments go out as soon as a batch has its money.",
    what: "What",
    reason: "Why",
    by: "Stopped by",
    at: "Since",
    lift: "Let payments go on",
    liftReason: "Why can they go on?",
    new: "Stop payments",
    kind: "Stop what",
    kinds: {
      programme: "One programme",
      country: "A whole country",
      rail: "One payment provider",
    } satisfies Record<StopKind, string>,
    subject: "Which one",
    choose: "Choose…",
    why: "Why?",
    button: "Stop payments now",
    stopped: "Payments are stopped.",
    lifted: "Payments go on.",
  },
  trail: {
    title: "Audit trail",
    lead: "Every change anybody or anything made, in a chain that shows if a row was touched.",
    verify: "Check the chain",
    verifying: "Checking every row…",
    intact: (rows: string, anchors: number) =>
      `The chain is unbroken. Checked: ${rows} rows, and ${String(anchors)} saved copies of its end.`,
    noAnchors: "No saved copy yet, so a trail rewritten from its first row would not show.",
    broken: (seq: string) => `The chain is broken at row ${seq}.`,
    breaks: VERIFY_BREAKS,
    record: "Record id",
    person: "Person or service id",
    search: "Show",
    clear: "Show everything",
    table: "The latest first",
    empty: "Nothing here",
    emptyHint: "Nothing was recorded for this id.",
    row: "Row",
    when: "When",
    who: "Who",
    did: "Did what",
    what: "To which record",
    reason: "Reason",
    hash: "Hash",
  },
  ledger: {
    title: "Ledger",
    lead: "Balances come from entries that can be added but never changed.",
    table: "Accounts",
    empty: "No accounts with money",
    emptyHint: "Show the empty ones too to see them all.",
    zeros: "Show empty accounts too",
    account: "Account",
    type: "Type",
    balance: "Balance",
    statement: (name: string, currency: string) => `${name} in ${currency}`,
    now: "Balance now",
    lines: "Entries, the oldest first",
    noLines: "No entries yet",
    when: "When",
    entry: "Entry",
    source: "Because of",
    debit: "Debit",
    credit: "Credit",
    entryName: (id: string) => `Entry ${id}`,
    posted: "Posted",
    rate: "Exchange rate",
    entryLines: "Both sides of the entry",
    trail: "See who booked it",
    batch: "Open the batch",
  },
};

export function messageFor(error: unknown): string {
  const { errors } = text;
  if (!(error instanceof ApiError)) return errors.other;
  const known = errors.codes[error.code];
  if (known !== undefined) return known;
  if (error.code === "offline") return errors.offline;
  if (error.status === 429) return errors.busy;
  if (error.status === 401) return errors.signedOut;
  if (error.status === 403) return errors.forbidden;
  if (error.status === 404) return errors.notFound;
  if (error.status === 0 || error.status >= 500) return errors.unclear;
  return errors.other;
}

/** Codes such as `number_changed_recently`, for which there is no better text. */
export const words = (code: string): string => {
  const plain = code.replaceAll(/[_.]/g, " ");
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};

const ACCOUNT_NAMES: Record<string, string> = {
  programme_fund: "Programme fund",
  payout_reserved: "Reserved for payouts",
  gateway_receivable: "Owed by payment gateways",
  bank_cash: "Bank",
  unallocated_donations: "Gifts not yet allocated",
  refund_clearing: "Set aside for refunds",
  general_reserve: "General reserve",
  fee_adjustments: "Fees lost on refunds",
  processing_fees: "Processing fees",
  rail_float: "Float",
  fx_clearing: "Currency conversion",
  fx_gain_loss: "Exchange gains and losses",
  fx_rounding: "Exchange rounding",
};
/** A name for `programme_fund:<id>` and the like. Their code is shown next to it. */
export function accountName(code: string, programmes: ReadonlyMap<string, string>): string {
  const [kind = "", subject = ""] = code.split(":");
  const name = ACCOUNT_NAMES[kind] ?? words(kind);
  if (kind === "rail_float") return `${name}, ${railName(subject)}`;
  const programme = programmes.get(subject);
  return programme === undefined ? name : `${name}, ${programme}`;
}

export const count = (n: number): string => n.toLocaleString(LOCALE);

/** A day such as 2027-01-15, the same in every time zone. */
export const day = (date: string): string =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString(LOCALE, {
    dateStyle: "medium",
    timeZone: "UTC",
  });

/** With seconds: what happened first matters here. In the reader's own time. */
export const moment = (time: string): string =>
  new Date(time).toLocaleString(LOCALE, { dateStyle: "medium", timeStyle: "medium" });
