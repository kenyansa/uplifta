// What the outside can reach. Anything not listed does not exist to it, so
// the services' internal endpoints stay internal. Whether this user may make
// this call is decided by the service, which knows its own rules.
import type { ServiceName } from "@uplifta/auth";
import type { Limit } from "./rate-limit.ts";

export interface ProxyRoute {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** The public path, with `:params`. */
  path: string;
  service: ServiceName;
  /** The service's own path, with the same params. */
  upstream: string;
  /**
   * Open to guests too. For a guest the service hears from the gateway
   * itself; a token that is sent must still be good.
   */
  anonymous?: boolean;
  /**
   * A provider's webhook: no user, no Idempotency-Key. The service checks its
   * signature, or the secret in its address, and recognises repeats. Names the
   * headers to pass on for that.
   */
  webhook?: readonly string[];
  /**
   * Signing in: this route alone gets the session cookie, and may set it. The
   * answer holds a token, so it is never stored: no Idempotency-Key, and the
   * service must make repeats harmless. Only the web apps' own pages may call.
   */
  session?: boolean;
  /**
   * The answer, or the request, holds personal data (ADR-0011): nothing of it
   * is stored, so no Idempotency-Key, and it is sent with `no-store`. Only for
   * reads, whose repeats change nothing but the audit trail.
   */
  secret?: boolean;
  /** Tell the service the caller's network, for the risk rules (§6.3). */
  clientNetwork?: boolean;
  /** A tighter limit per address than the general one. */
  perAddress?: Limit;
  timeoutMs?: number;
}

/** Keep under the idempotency lock (LOCK_MS in app.ts). */
export const DEFAULT_TIMEOUT_MS = 10_000;
const RECON_MATCH_TIMEOUT_MS = 45_000;

/** A card gateway is asked more than once behind these. */
const PAYMENT_TIMEOUT_MS = 45_000;

export const ROUTES: readonly ProxyRoute[] = [
  {
    method: "POST",
    path: "/api/donations",
    service: "donation-svc",
    upstream: "/donations",
    anonymous: true,
    clientNetwork: true,
    timeoutMs: PAYMENT_TIMEOUT_MS,
  },
  {
    method: "GET",
    path: "/api/donations",
    service: "donation-svc",
    upstream: "/donations",
  },
  {
    method: "GET",
    path: "/api/donations/:id",
    service: "donation-svc",
    upstream: "/donations/:id",
    anonymous: true,
  },
  {
    method: "POST",
    path: "/api/donations/:id/confirm",
    service: "donation-svc",
    upstream: "/donations/:id/confirm",
    anonymous: true,
    clientNetwork: true,
    timeoutMs: PAYMENT_TIMEOUT_MS,
  },
  {
    method: "POST",
    path: "/api/donations/:id/refund",
    service: "donation-svc",
    upstream: "/donations/:id/refund",
    timeoutMs: PAYMENT_TIMEOUT_MS,
  },
  {
    method: "GET",
    path: "/api/donations/:id/refund-request",
    service: "donation-svc",
    upstream: "/donations/:id/refund-request",
  },
  {
    method: "POST",
    path: "/api/donations/:id/refund-request",
    service: "donation-svc",
    upstream: "/donations/:id/refund-request",
    timeoutMs: PAYMENT_TIMEOUT_MS,
  },
  {
    method: "GET",
    path: "/api/refund-requests",
    service: "donation-svc",
    upstream: "/refund-requests",
  },
  {
    method: "POST",
    path: "/api/refund-requests/:id/decline",
    service: "donation-svc",
    upstream: "/refund-requests/:id/decline",
  },
  {
    method: "GET",
    path: "/api/monthly-gifts",
    service: "donation-svc",
    upstream: "/monthly-gifts",
  },
  {
    method: "POST",
    path: "/api/monthly-gifts/:id/cancel",
    service: "donation-svc",
    upstream: "/monthly-gifts/:id/cancel",
  },
  {
    method: "POST",
    path: "/api/webhooks/paypal",
    service: "donation-svc",
    upstream: "/webhooks/paypal",
    webhook: [
      "paypal-auth-algo",
      "paypal-cert-url",
      "paypal-transmission-id",
      "paypal-transmission-sig",
      "paypal-transmission-time",
    ],
    timeoutMs: PAYMENT_TIMEOUT_MS,
  },
  {
    // Not signed: the secret in the address is the proof (donation-svc).
    method: "POST",
    path: "/api/webhooks/daraja/:id/:secret",
    service: "donation-svc",
    upstream: "/webhooks/daraja/:id/:secret",
    webhook: [],
  },
  {
    // How a payout ended. Not signed either, so also with a secret (payout-svc).
    // Only for rails connected to a real sandbox: the simulator is not outside.
    method: "POST",
    path: "/api/rail-callbacks/mpesa-ke/:kind/:reference/:secret",
    service: "payout-svc",
    upstream: "/rail-callbacks/mpesa-ke/:kind/:reference/:secret",
    webhook: [],
  },
  {
    // The beneficiary's menu, each step of a session (notify-svc, PLAN 4.3).
    // Africa's Talking signs nothing: the secret in the address is the proof.
    method: "POST",
    path: "/api/beneficiary-channel/ussd/:secret",
    service: "notify-svc",
    upstream: "/ussd/:secret",
    webhook: [],
  },
  {
    // A text message to us: a grievance.
    method: "POST",
    path: "/api/beneficiary-channel/sms/:secret",
    service: "notify-svc",
    upstream: "/sms/incoming/:secret",
    webhook: [],
  },
  {
    method: "POST",
    path: "/api/sign-in/links",
    service: "signin-svc",
    upstream: "/links",
    session: true,
    // Each sends an email to whatever address the caller names.
    perAddress: { burst: 10, perSecond: 1 / 60 },
  },
  {
    method: "POST",
    path: "/api/sign-in/session",
    service: "signin-svc",
    upstream: "/session",
    session: true,
  },
  {
    method: "POST",
    path: "/api/sign-in/session/refresh",
    service: "signin-svc",
    upstream: "/session/refresh",
    session: true,
  },
  {
    method: "POST",
    path: "/api/sign-in/session/end",
    service: "signin-svc",
    upstream: "/session/end",
    session: true,
  },
  {
    method: "GET",
    path: "/api/giving-options",
    service: "donation-svc",
    upstream: "/giving-options",
    anonymous: true,
  },
  {
    method: "GET",
    path: "/api/ledger/accounts",
    service: "ledger-svc",
    upstream: "/accounts",
  },
  {
    method: "GET",
    path: "/api/ledger/entries/:id",
    service: "ledger-svc",
    upstream: "/entries/:id",
  },
  {
    method: "GET",
    path: "/api/ledger/accounts/:code",
    service: "ledger-svc",
    upstream: "/accounts/:code",
  },
  {
    method: "GET",
    path: "/api/ledger/accounts/:code/statement",
    service: "ledger-svc",
    upstream: "/accounts/:code/statement",
  },
  {
    method: "POST",
    path: "/api/ledger/allocations",
    service: "ledger-svc",
    upstream: "/allocations",
  },
  {
    method: "GET",
    path: "/api/ledger/allocations/waiting",
    service: "ledger-svc",
    upstream: "/allocations/waiting",
  },
  {
    method: "GET",
    path: "/api/ledger/fx-rates/latest",
    service: "ledger-svc",
    upstream: "/fx-rates/latest",
  },
  {
    method: "GET",
    path: "/api/ledger/fx-rates/:rate_id",
    service: "ledger-svc",
    upstream: "/fx-rates/:rate_id",
  },
  {
    method: "GET",
    path: "/api/risk/decisions",
    service: "risk-svc",
    upstream: "/decisions",
  },
  {
    method: "GET",
    path: "/api/risk/blocks",
    service: "risk-svc",
    upstream: "/blocks",
  },
  {
    method: "POST",
    path: "/api/risk/blocks/:id/lift",
    service: "risk-svc",
    upstream: "/blocks/:id/lift",
  },
  {
    method: "GET",
    path: "/api/risk/cases",
    service: "risk-svc",
    upstream: "/cases",
  },
  {
    method: "GET",
    path: "/api/risk/cases/:id",
    service: "risk-svc",
    upstream: "/cases/:id",
  },
  {
    method: "POST",
    path: "/api/risk/cases/:id/decisions",
    service: "risk-svc",
    upstream: "/cases/:id/decisions",
  },
  {
    method: "GET",
    path: "/api/risk/programmes/:id/thresholds",
    service: "risk-svc",
    upstream: "/programmes/:id/thresholds",
  },
  {
    method: "PUT",
    path: "/api/risk/programmes/:id/thresholds",
    service: "risk-svc",
    upstream: "/programmes/:id/thresholds",
  },
  {
    method: "GET",
    path: "/api/risk/fraud-loss",
    service: "risk-svc",
    upstream: "/fraud-loss",
  },
  {
    method: "GET",
    path: "/api/recon/cases",
    service: "recon-svc",
    upstream: "/cases",
  },
  {
    method: "GET",
    path: "/api/recon/cases/:id",
    service: "recon-svc",
    upstream: "/cases/:id",
  },
  {
    method: "POST",
    path: "/api/recon/cases/:id/take",
    service: "recon-svc",
    upstream: "/cases/:id/take",
  },
  {
    method: "POST",
    path: "/api/recon/cases/:id/explain",
    service: "recon-svc",
    upstream: "/cases/:id/explain",
  },
  {
    method: "POST",
    path: "/api/recon/cases/:id/adjustments",
    service: "recon-svc",
    upstream: "/cases/:id/adjustments",
  },
  {
    method: "POST",
    path: "/api/recon/adjustments/:id/decisions",
    service: "recon-svc",
    upstream: "/adjustments/:id/decisions",
  },
  {
    method: "GET",
    path: "/api/recon/report",
    service: "recon-svc",
    upstream: "/report",
  },
  // Reads a day's statement from the simulator or payout-svc, then matches it.
  {
    method: "POST",
    path: "/api/recon/days/:rail/:day/match",
    service: "recon-svc",
    upstream: "/days/:rail/:day/match",
    timeoutMs: RECON_MATCH_TIMEOUT_MS,
  },
  {
    method: "POST",
    path: "/api/programmes",
    service: "registry-svc",
    upstream: "/programmes",
  },
  {
    method: "GET",
    path: "/api/programmes",
    service: "registry-svc",
    upstream: "/programmes",
  },
  {
    method: "GET",
    path: "/api/programmes/:id",
    service: "registry-svc",
    upstream: "/programmes/:id",
  },
  {
    method: "POST",
    path: "/api/programmes/:id/cycles",
    service: "registry-svc",
    upstream: "/programmes/:id/cycles",
  },
  {
    method: "GET",
    path: "/api/programmes/:id/cycles",
    service: "registry-svc",
    upstream: "/programmes/:id/cycles",
  },
  {
    method: "GET",
    path: "/api/cycles/:id",
    service: "registry-svc",
    upstream: "/cycles/:id",
  },
  {
    method: "POST",
    path: "/api/programmes/:id/announce",
    service: "registry-svc",
    upstream: "/programmes/:id/announce",
  },
  {
    method: "POST",
    path: "/api/programmes/:id/areas",
    service: "registry-svc",
    upstream: "/programmes/:id/areas",
  },
  {
    method: "GET",
    path: "/api/programmes/:id/areas",
    service: "registry-svc",
    upstream: "/programmes/:id/areas",
  },
  {
    method: "POST",
    path: "/api/programmes/:id/households",
    service: "registry-svc",
    upstream: "/programmes/:id/households",
  },
  {
    method: "POST",
    path: "/api/programmes/:id/enrollments",
    service: "registry-svc",
    upstream: "/programmes/:id/enrollments",
  },
  {
    method: "GET",
    path: "/api/programmes/:id/beneficiaries",
    service: "registry-svc",
    upstream: "/programmes/:id/beneficiaries",
  },
  {
    method: "GET",
    path: "/api/beneficiaries/:id",
    service: "registry-svc",
    upstream: "/beneficiaries/:id",
  },
  {
    method: "POST",
    path: "/api/beneficiaries/:id/decisions",
    service: "registry-svc",
    upstream: "/beneficiaries/:id/decisions",
  },
  {
    method: "GET",
    path: "/api/beneficiaries/:id/duplicates",
    service: "registry-svc",
    upstream: "/beneficiaries/:id/duplicates",
  },
  {
    method: "GET",
    path: "/api/programmes/:id/rule-sets",
    service: "registry-svc",
    upstream: "/programmes/:id/rule-sets",
  },
  {
    method: "POST",
    path: "/api/programmes/:id/rule-sets",
    service: "registry-svc",
    upstream: "/programmes/:id/rule-sets",
  },
  {
    method: "POST",
    path: "/api/programmes/:id/eligibility",
    service: "registry-svc",
    upstream: "/programmes/:id/eligibility",
  },
  {
    method: "GET",
    path: "/api/beneficiaries/:id/eligibility",
    service: "registry-svc",
    upstream: "/beneficiaries/:id/eligibility",
  },
  {
    method: "PUT",
    path: "/api/programmes/:id/checks",
    service: "registry-svc",
    upstream: "/programmes/:id/checks",
  },
  {
    method: "GET",
    path: "/api/programmes/:id/verifications",
    service: "registry-svc",
    upstream: "/programmes/:id/verifications",
  },
  {
    method: "POST",
    path: "/api/beneficiaries/:id/verify",
    service: "registry-svc",
    upstream: "/beneficiaries/:id/verify",
  },
  {
    method: "GET",
    path: "/api/programmes/:id/back-checks",
    service: "registry-svc",
    upstream: "/programmes/:id/back-checks",
  },
  {
    method: "POST",
    path: "/api/back-checks/:id/results",
    service: "registry-svc",
    upstream: "/back-checks/:id/results",
  },
  // The Registry module (PLAN 3.8).
  {
    method: "GET",
    path: "/api/beneficiaries/:id/history",
    service: "registry-svc",
    upstream: "/beneficiaries/:id/history",
  },
  {
    method: "GET",
    path: "/api/beneficiaries/:id/tokens",
    service: "registry-svc",
    upstream: "/beneficiaries/:id/tokens",
  },
  {
    // The body is a number: never stored.
    method: "POST",
    path: "/api/beneficiaries/search",
    service: "registry-svc",
    upstream: "/beneficiaries/search",
    secret: true,
  },
  // Grievances (PLAN 4.3). Their words are revealed through the vault, below.
  {
    method: "GET",
    path: "/api/grievances",
    service: "registry-svc",
    upstream: "/grievances",
  },
  {
    method: "GET",
    path: "/api/grievances/:id",
    service: "registry-svc",
    upstream: "/grievances/:id",
  },
  {
    method: "POST",
    path: "/api/grievances/:id/take",
    service: "registry-svc",
    upstream: "/grievances/:id/take",
  },
  {
    method: "POST",
    path: "/api/grievances/:id/hold",
    service: "registry-svc",
    upstream: "/grievances/:id/hold",
  },
  {
    method: "POST",
    path: "/api/grievances/:id/resolve",
    service: "registry-svc",
    upstream: "/grievances/:id/resolve",
  },
  // Uplifta Insights (§10, ADR-0014): figures only, from insights-svc's read models.
  {
    method: "GET",
    path: "/api/insights/impact",
    service: "insights-svc",
    upstream: "/impact",
    anonymous: true,
  },
  {
    method: "GET",
    path: "/api/insights/my-gifts",
    service: "insights-svc",
    upstream: "/my-gifts",
  },
  {
    method: "GET",
    path: "/api/insights/dashboard",
    service: "insights-svc",
    upstream: "/dashboard",
  },
  {
    method: "GET",
    path: "/api/insights/ledger-flows",
    service: "insights-svc",
    upstream: "/ledger-flows",
  },
  // Staff reveal a field, a photo or consent evidence, straight from the vault (D33).
  {
    method: "POST",
    path: "/api/vault/tokens/:token/detokenise",
    service: "vault-svc",
    upstream: "/tokens/:token/detokenise",
    secret: true,
  },
  {
    method: "POST",
    path: "/api/vault/files/:token/read",
    service: "vault-svc",
    upstream: "/files/:token/read",
    secret: true,
  },
  // Uplifta Field's sync (§9.3). Each record is signed by its phone as well.
  {
    method: "POST",
    path: "/api/devices",
    service: "registry-svc",
    upstream: "/devices",
  },
  {
    method: "GET",
    path: "/api/devices",
    service: "registry-svc",
    upstream: "/devices",
  },
  {
    method: "POST",
    path: "/api/devices/:id/revoke",
    service: "registry-svc",
    upstream: "/devices/:id/revoke",
  },
  {
    // Each record is checked and tokenised in the vault, in order: a batch takes a while.
    method: "POST",
    path: "/api/sync/records",
    service: "registry-svc",
    upstream: "/sync/records",
    timeoutMs: 45_000,
  },
  {
    method: "GET",
    path: "/api/sync/changes",
    service: "registry-svc",
    upstream: "/sync/changes",
  },
  {
    method: "GET",
    path: "/api/sync/records/:revision_id",
    service: "registry-svc",
    upstream: "/sync/records/:revision_id",
  },
  {
    method: "POST",
    path: "/api/sync/files",
    service: "registry-svc",
    upstream: "/sync/files",
  },
  {
    method: "PUT",
    path: "/api/sync/files/:id/parts/:n",
    service: "registry-svc",
    upstream: "/sync/files/:id/parts/:n",
  },
  {
    method: "GET",
    path: "/api/programmes/:id/held",
    service: "registry-svc",
    upstream: "/programmes/:id/held",
  },
  {
    method: "POST",
    path: "/api/held/:id/decisions",
    service: "registry-svc",
    upstream: "/held/:id/decisions",
  },
  {
    method: "POST",
    path: "/api/rail-simulator/people",
    service: "rail-simulator",
    upstream: "/people",
  },
  {
    method: "POST",
    path: "/api/agents",
    service: "registry-svc",
    upstream: "/agents",
  },
  {
    method: "GET",
    path: "/api/agents",
    service: "registry-svc",
    upstream: "/agents",
  },
  {
    method: "POST",
    path: "/api/agents/:id/decisions",
    service: "registry-svc",
    upstream: "/agents/:id/decisions",
  },
  {
    // From an independent agent, who is no user of ours: registry-svc checks
    // the signature, and recognises repeats by the registration's id.
    method: "POST",
    path: "/api/payout-numbers",
    service: "registry-svc",
    upstream: "/payout-numbers",
    webhook: ["x-uplifta-agent-signature"],
  },
  {
    method: "POST",
    path: "/api/payout-batches",
    service: "payout-svc",
    upstream: "/batches",
  },
  {
    method: "GET",
    path: "/api/payout-batches",
    service: "payout-svc",
    upstream: "/batches",
  },
  {
    method: "GET",
    path: "/api/payout-batches/:id",
    service: "payout-svc",
    upstream: "/batches/:id",
  },
  {
    method: "GET",
    path: "/api/payout-batches/:id/transfers",
    service: "payout-svc",
    upstream: "/batches/:id/transfers",
  },
  {
    method: "POST",
    path: "/api/payout-batches/:id/approve",
    service: "payout-svc",
    upstream: "/batches/:id/approve",
  },
  {
    method: "POST",
    path: "/api/payout-batches/:id/cancel",
    service: "payout-svc",
    upstream: "/batches/:id/cancel",
  },
  {
    method: "POST",
    path: "/api/payout-batches/:id/fund",
    service: "payout-svc",
    upstream: "/batches/:id/fund",
  },
  {
    method: "GET",
    path: "/api/payout-reviews",
    service: "payout-svc",
    upstream: "/reviews",
  },
  {
    method: "GET",
    path: "/api/payout-transfers/:id",
    service: "payout-svc",
    upstream: "/transfers/:id",
  },
  {
    method: "POST",
    path: "/api/payout-transfers/:id/resolutions",
    service: "payout-svc",
    upstream: "/transfers/:id/resolutions",
  },
  {
    method: "POST",
    path: "/api/payout-resolutions/:id/approve",
    service: "payout-svc",
    upstream: "/resolutions/:id/approve",
  },
  {
    method: "POST",
    path: "/api/payout-resolutions/:id/reject",
    service: "payout-svc",
    upstream: "/resolutions/:id/reject",
  },
  {
    method: "GET",
    path: "/api/payout-stops",
    service: "payout-svc",
    upstream: "/stops",
  },
  {
    method: "POST",
    path: "/api/payout-stops",
    service: "payout-svc",
    upstream: "/stops",
  },
  {
    method: "POST",
    path: "/api/payout-stops/:id/lift",
    service: "payout-svc",
    upstream: "/stops/:id/lift",
  },
  {
    method: "GET",
    path: "/api/rail-simulator/settings",
    service: "rail-simulator",
    upstream: "/settings",
  },
  {
    method: "PUT",
    path: "/api/rail-simulator/settings/:rail",
    service: "rail-simulator",
    upstream: "/settings/:rail",
  },
  {
    method: "GET",
    path: "/api/audit/events",
    service: "audit-svc",
    upstream: "/audit/events",
  },
  {
    method: "GET",
    path: "/api/audit/verify",
    service: "audit-svc",
    upstream: "/audit/verify",
    // It walks the whole chain.
    timeoutMs: 45_000,
  },
];
