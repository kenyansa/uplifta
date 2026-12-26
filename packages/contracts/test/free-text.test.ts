// PII in an event is refused by its field's name (`defineEvent`). A name alone
// does not stop somebody from writing a phone number into a field called
// `note`, so no field may hold free text, except those listed here.
import { expect, it } from "vitest";
import { z } from "zod";
import { events } from "../src/index.ts";

/** Why each is safe. */
const OUR_ID = "an id that we made, or Keycloak's id for somebody";
const PROVIDER_ID = "the provider's own id of a payment; M-Pesa's that ends in a phone is sealed";
const ALLOWED: Record<string, string> = {
  "audit.recorded.reason": "typed by staff: scrubbed by recordAudit; names cannot be recognised",
  "audit.recorded.actor.id": "an id; recordAudit refuses an email address",
  "audit.recorded.target.id": OUR_ID,
  "allocation.made.fx_rate_id": OUR_ID,
  "allocation.reversed.fx_rate_id": OUR_ID,
  "ledger.entry.posted.fx_rate_id": OUR_ID,
  "ledger.entry.posted.source_id": OUR_ID,
  "registry.beneficiary_enrolled.officer_id": OUR_ID,
  "registry.photo_checked.officer_id": OUR_ID,
  "registry.payout_number_registered.agent_id": OUR_ID,
  "donation.payment_declined.failure_code": "a code of ours or the gateway's",
  "donation.succeeded.gateway_reference": PROVIDER_ID,
  "donation.refunded.gateway_reference": PROVIDER_ID,
  "donation.disputed.gateway_reference": PROVIDER_ID,
  "donation.dispute_closed.gateway_reference": PROVIDER_ID,
  "payout.transfer_changed.attempts.rail_id": PROVIDER_ID,
};

const BOUND = ["pattern", "format", "enum", "const"];

function freeText(node: unknown, path: string): string[] {
  if (node === null || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap((item) => freeText(item, path));
  const schema = node as Record<string, unknown>;
  const own = schema["type"] === "string" && !BOUND.some((key) => key in schema) ? [path] : [];
  const properties = Object.entries((schema["properties"] ?? {}) as Record<string, unknown>);
  return [
    ...own,
    ...properties.flatMap(([name, child]) => freeText(child, `${path}.${name}`)),
    ...["items", "anyOf", "oneOf", "allOf"].flatMap((key) => freeText(schema[key], path)),
  ];
}

it("no event has a field for free text, but those that are known to be safe", () => {
  const found = events.definitions.flatMap(({ type, payload }) =>
    freeText(z.toJSONSchema(payload, { io: "input", unrepresentable: "any" }), type),
  );
  expect([...new Set(found)].sort()).toEqual(Object.keys(ALLOWED).sort());
});
