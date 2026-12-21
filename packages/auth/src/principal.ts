// Who can call Uplifta (spec §5.4).

export const STAFF_ROLES = [
  "field_officer",
  "verifier",
  "programme_manager",
  "finance_maker",
  "finance_approver",
  "risk_analyst",
  "auditor",
  "admin",
  /** Allegations against staff, and nothing else (D41). */
  "integrity_officer",
] as const;
export const ROLES = ["donor", ...STAFF_ROLES] as const;

export type StaffRole = (typeof STAFF_ROLES)[number];
export type Role = (typeof ROLES)[number];

/**
 * The header in which the gateway tells a service where a caller is, for risk
 * rules (§6.3). Only the gateway sets it: what a caller sends is not passed on.
 */
export const CLIENT_NETWORK = "x-uplifta-client-network";

/** Every service of CLAUDE.md §3. */
export const SERVICE_NAMES = [
  "api-gateway",
  "donation-svc",
  "ledger-svc",
  "risk-svc",
  "payout-svc",
  "registry-svc",
  "vault-svc",
  "recon-svc",
  "audit-svc",
  "notify-svc",
  "insights-svc",
  "rail-simulator",
  "signin-svc",
] as const;
export type ServiceName = (typeof SERVICE_NAMES)[number];

/** In a user's countries or programmes: all of them. */
export const ALL = "*";

export interface UserPrincipal {
  type: "user";
  /** The identity provider's id for them: never an email or a name. */
  id: string;
  roles: readonly Role[];
  /** Countries (ISO 3166-1 alpha-2) they work in, or `*`. Empty: none. */
  countries: readonly string[];
  /** Programme ids they work on, or `*`. Empty: none. */
  programmes: readonly string[];
}

export interface ServicePrincipal {
  type: "service";
  id: ServiceName;
}

export type Principal = UserPrincipal | ServicePrincipal;

export const isStaffRole = (role: Role): role is StaffRole => role !== "donor";
export const isServiceName = (name: string): name is ServiceName =>
  (SERVICE_NAMES as readonly string[]).includes(name);
