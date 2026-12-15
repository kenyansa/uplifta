import type { Principal } from "@uplifta/auth";

/** Who the audit trail says did it. */
export type Actor = Pick<Principal, "type" | "id">;

/** For what the ledger does by itself: seeding, fetching rates, booking from events. */
export const LEDGER: Actor = { type: "service", id: "ledger-svc" };

export const auditedBy = ({ type, id }: Actor) => ({
  producer: "ledger-svc",
  actor: { type, id },
});
