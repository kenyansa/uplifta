// What the outside can reach. Anything not listed does not exist to it, so
// the services' internal endpoints stay internal. Whether this user may make
// this call is decided by the service, which knows its own rules.
import type { ServiceName } from "@uplifta/auth";

export interface ProxyRoute {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** The public path, with `:params`. */
  path: string;
  service: ServiceName;
  /** The service's own path, with the same params. */
  upstream: string;
  /** Open to callers who are not signed in. The service then hears from the gateway itself. */
  anonymous?: boolean;
  timeoutMs?: number;
}

/** Keep under the idempotency lock (LOCK_MS in app.ts). */
export const DEFAULT_TIMEOUT_MS = 10_000;

export const ROUTES: readonly ProxyRoute[] = [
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
    path: "/api/audit/verify",
    service: "audit-svc",
    upstream: "/audit/verify",
    // It walks the whole chain.
    timeoutMs: 45_000,
  },
];
