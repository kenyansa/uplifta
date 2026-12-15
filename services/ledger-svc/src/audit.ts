/**
 * Who the audit trail says did it. Until callers are authenticated (PLAN 1.4)
 * the ledger can vouch only for itself.
 */
export const LEDGER_ACTOR = {
  producer: "ledger-svc",
  actor: { type: "service", id: "ledger-svc" },
} as const;
