// The modules of §2 and who sees them. This only decides what is shown: the
// services decide what somebody may do, whatever this says.
import type { Staff } from "./auth.ts";

export const FINANCE = ["finance_maker", "finance_approver"];
export const READ_PAYOUTS = [...FINANCE, "programme_manager", "risk_analyst", "auditor"];
/** Stopping is the safe side, so many may (payout-svc). */
export const STOP_PAYOUTS = [...FINANCE, "programme_manager", "risk_analyst", "admin"];
const STAFF = [...READ_PAYOUTS, "field_officer", "verifier", "admin"];
/** Who may read people's records, a programme's areas and its rules (registry-svc). */
export const READ_REGISTRY = [
  "field_officer",
  "verifier",
  "programme_manager",
  "risk_analyst",
  "auditor",
];

/** Who looks into grievances about payments, and everything else but staff (registry-svc). */
export const GRIEVANCE_HANDLERS = ["verifier", "risk_analyst"];
/** Allegations against staff: nobody else, admins included (D41). */
export const INTEGRITY = ["integrity_officer"];

export interface PageLink {
  id:
    | "programmes"
    | "batches"
    | "reviews"
    | "stops"
    | "reconciliation"
    | "grievances"
    | "trail"
    | "ledger"
    | "registry"
    | "verify"
    | "insights-programmes"
    | "insights-payouts"
    | "insights-money"
    | "insights-risk"
    | "settings";
  path: string;
  roles: readonly string[];
  /** Comes with a later step of PLAN.md. */
  later?: true;
}
export interface Module {
  id: "programmes" | "registry" | "verify" | "beneficiary" | "pay" | "insights" | "trace" | "admin";
  pages: readonly PageLink[];
}

export const MODULES: readonly Module[] = [
  { id: "programmes", pages: [{ id: "programmes", path: "/programmes", roles: STAFF }] },
  {
    id: "registry",
    pages: [
      {
        id: "registry",
        path: "/registry",
        roles: READ_REGISTRY,
      },
    ],
  },
  {
    id: "verify",
    pages: [
      {
        id: "verify",
        path: "/verify",
        roles: ["verifier", "risk_analyst", "auditor"],
      },
    ],
  },
  {
    id: "beneficiary",
    pages: [
      {
        id: "grievances",
        path: "/beneficiary/grievances",
        roles: [...GRIEVANCE_HANDLERS, ...INTEGRITY, "auditor"],
      },
    ],
  },
  {
    id: "pay",
    pages: [
      { id: "batches", path: "/pay/batches", roles: READ_PAYOUTS },
      { id: "reviews", path: "/pay/reviews", roles: READ_PAYOUTS },
      { id: "stops", path: "/pay/stops", roles: [...STOP_PAYOUTS, "auditor"] },
      { id: "reconciliation", path: "/pay/reconciliation", roles: [...FINANCE, "auditor"] },
    ],
  },
  {
    id: "trace",
    pages: [
      { id: "trail", path: "/trace/audit", roles: ["auditor"] },
      { id: "ledger", path: "/trace/ledger", roles: [...FINANCE, "auditor"] },
    ],
  },
  {
    id: "insights",
    // Figures only, no personal data: every staff role (D47).
    pages: [
      { id: "insights-programmes", path: "/insights/programmes", roles: [...STAFF, ...INTEGRITY] },
      { id: "insights-payouts", path: "/insights/payouts", roles: [...STAFF, ...INTEGRITY] },
      { id: "insights-money", path: "/insights/money", roles: [...STAFF, ...INTEGRITY] },
      { id: "insights-risk", path: "/insights/risk", roles: [...STAFF, ...INTEGRITY] },
    ],
  },
  { id: "admin", pages: [{ id: "settings", path: "/admin", roles: ["admin"], later: true }] },
];

export const hasRole = (staff: Pick<Staff, "roles">, roles: readonly string[]): boolean =>
  staff.roles.some((role) => roles.includes(role));

/** The modules somebody sees, each with the pages they see. */
export const modulesFor = (staff: Pick<Staff, "roles">): Module[] =>
  MODULES.map((module) => ({
    ...module,
    pages: module.pages.filter(({ roles }) => hasRole(staff, roles)),
  })).filter(({ pages }) => pages.length > 0);

/** Admins run the platform and never approve payments, whatever else they are (§5.4). */
export const mayApprove = (staff: Pick<Staff, "roles">): boolean =>
  hasRole(staff, ["finance_approver"]) && !hasRole(staff, ["admin"]);

/** Whether somebody works there. `*` is everywhere. */
export const covers = (allowed: readonly string[], wanted: string): boolean =>
  allowed.includes("*") || allowed.includes(wanted);
