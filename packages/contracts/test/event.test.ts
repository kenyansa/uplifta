import { money } from "@uplifta/money";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ContractError,
  createEvent,
  createRegistry,
  defineEvent,
  encodeEvent,
  moneyWire,
  token,
  uuidV7,
  uuidV7String,
} from "../src/index.ts";

// A small event used only by these tests.
const ThingHappenedV1 = defineEvent({
  type: "test.thing_happened",
  version: 1,
  topic: "audit.events",
  payload: z.strictObject({
    thing_id: uuidV7String,
    amount: moneyWire,
    contact: z.strictObject({ phone_token: token("phone") }),
  }),
});
const registry = createRegistry([ThingHappenedV1]);

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";

function validWire(): Record<string, unknown> {
  return {
    event_id: uuidV7(),
    type: "test.thing_happened",
    version: 1,
    occurred_at: "2026-12-14T12:00:00.000Z",
    producer: "donation-svc",
    trace_id: TRACE,
    aggregate_id: "agg-1",
    aggregate_version: 1,
    payload: {
      thing_id: uuidV7(),
      amount: { amount_minor: "5000", currency: "GBP" },
      contact: { phone_token: "tok_phone_8f3a9c2b1d" },
    },
  };
}

function without(record: Record<string, unknown>, key: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));
}

function expectContractError(fn: () => unknown, code: string): void {
  expect(fn).toThrow(ContractError);
  expect(fn).toThrow(expect.objectContaining({ code }));
}

describe("parsing an event", () => {
  it("accepts a valid event and decodes money to Money", () => {
    const event = registry.parse(validWire());
    expect(event.type).toBe("test.thing_happened");
    expect(event.payload.amount).toEqual(money(5000n, "GBP"));
  });

  it.each([
    "event_id",
    "type",
    "version",
    "occurred_at",
    "producer",
    "trace_id",
    "aggregate_id",
    "aggregate_version",
    "payload",
  ])("rejects an event with a missing %s (PLAN 0.6)", (field) => {
    const wire = without(validWire(), field);
    expect(() => registry.parse(wire)).toThrow(ContractError);
  });

  it.each(["thing_id", "amount", "contact"])("rejects a payload with a missing %s", (field) => {
    const wire = validWire();
    wire["payload"] = without(wire["payload"] as Record<string, unknown>, field);
    expectContractError(() => registry.parse(wire), "INVALID_EVENT");
  });

  it.each([
    ["phone", "+254712345678"],
    ["national_id", "12345678"],
    ["full_name", "Jane Doe"],
  ])("rejects a payload carrying a raw PII field %j (PLAN 0.6)", (field, value) => {
    const wire = validWire();
    (wire["payload"] as Record<string, unknown>)[field] = value;
    expectContractError(() => registry.parse(wire), "INVALID_EVENT");
  });

  it("rejects raw PII nested inside the payload", () => {
    const wire = validWire();
    (wire["payload"] as { contact: Record<string, unknown> }).contact["phone"] = "0712345678";
    expectContractError(() => registry.parse(wire), "INVALID_EVENT");
  });

  it("rejects an unknown field on the envelope", () => {
    const wire = { ...validWire(), principal_email: "a@b.co" };
    expectContractError(() => registry.parse(wire), "INVALID_EVENT");
  });

  it.each([
    ["event_id", "3f2504e0-4f89-41d3-9a0c-0305e82c3301"],
    ["occurred_at", "2026-12-14T15:00:00+03:00"],
    ["trace_id", "not-a-trace"],
    ["aggregate_version", 0],
    ["aggregate_version", 1.5],
    ["producer", "Donation Service"],
  ])("rejects an invalid %s: %j", (field, value) => {
    const wire = { ...validWire(), [field]: value };
    expectContractError(() => registry.parse(wire), "INVALID_EVENT");
  });

  it("names an unknown type or version as UNKNOWN_EVENT", () => {
    expectContractError(() => registry.parse({ ...validWire(), version: 2 }), "UNKNOWN_EVENT");
    expectContractError(
      () => registry.parse({ ...validWire(), type: "test.other" }),
      "UNKNOWN_EVENT",
    );
  });

  it("rejects something that is not an event at all", () => {
    for (const input of [null, "event", 42, [], {}]) {
      expectContractError(() => registry.parse(input), "INVALID_EVENT");
    }
  });

  it("says which field is wrong", () => {
    const wire = validWire();
    (wire["payload"] as Record<string, unknown>)["amount"] = {
      amount_minor: 5000,
      currency: "GBP",
    };
    try {
      registry.parse(wire);
      expect.unreachable();
    } catch (error) {
      expect((error as ContractError).issues.join("\n")).toContain("payload.amount.amount_minor");
    }
  });
});

describe("producing an event", () => {
  const fields = {
    producer: "donation-svc",
    trace_id: TRACE,
    aggregate_id: "agg-1",
    aggregate_version: 3,
    payload: {
      thing_id: uuidV7(),
      amount: money(-12n, "UGX"),
      contact: { phone_token: "tok_phone_8f3a9c2b1d" },
    },
  };

  it("fills in a UUIDv7 event_id and a UTC occurred_at", () => {
    const event = createEvent(ThingHappenedV1, fields);
    expect(uuidV7String.safeParse(event.event_id).success).toBe(true);
    expect(event.occurred_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(event).toMatchObject({ type: "test.thing_happened", version: 1 });
  });

  it("round-trips through JSON exactly: create, encode, stringify, parse", () => {
    const event = createEvent(ThingHappenedV1, fields);
    const json = JSON.stringify(encodeEvent(ThingHappenedV1, event));
    expect(json).toContain('"amount_minor":"-12"');
    expect(registry.parse(JSON.parse(json))).toEqual(event);
  });

  it("refuses to create an invalid event", () => {
    expectContractError(
      () => createEvent(ThingHappenedV1, { ...fields, trace_id: "nope" }),
      "INVALID_EVENT",
    );
    expectContractError(
      () =>
        createEvent(ThingHappenedV1, {
          ...fields,
          payload: { ...fields.payload, contact: { phone_token: "+254712345678" } },
        }),
      "INVALID_EVENT",
    );
  });
});

describe("defining an event", () => {
  const base = { type: "test.defined", version: 1, topic: "audit.events" } as const;

  it.each([
    ["a top-level PII field", z.strictObject({ phone: z.string() }), "phone"],
    [
      "a nested PII field",
      z.strictObject({ donor: z.strictObject({ email: z.string() }) }),
      "donor.email",
    ],
    [
      "a PII field inside an array",
      z.strictObject({ cards: z.array(z.strictObject({ card_number: z.string() })) }),
      "cards[].card_number",
    ],
  ])("refuses %s, naming the path", (_, payload, path) => {
    try {
      defineEvent({ ...base, payload });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ContractError);
      expect(error).toMatchObject({ code: "PII_FIELD" });
      expect((error as ContractError).issues).toContain(path);
    }
  });

  it("refuses non-strict objects, which would let unknown fields (and PII) through", () => {
    expectContractError(
      () => defineEvent({ ...base, payload: z.object({ a: z.string() }) }),
      "INVALID_DEFINITION",
    );
    expectContractError(
      () =>
        defineEvent({ ...base, payload: z.strictObject({ m: z.record(z.string(), z.string()) }) }),
      "INVALID_DEFINITION",
    );
  });

  it.each([
    ["a type without a dot", { type: "donation" }],
    ["an upper-case type", { type: "Donation.Succeeded" }],
    ["version 0", { version: 0 }],
    ["a fractional version", { version: 1.5 }],
    ["an unknown topic", { topic: "donations" }],
  ])("refuses %s", (_, override) => {
    expectContractError(
      () =>
        defineEvent({
          ...base,
          payload: z.strictObject({ a: z.string() }),
          ...override,
        } as Parameters<typeof defineEvent>[0]),
      "INVALID_DEFINITION",
    );
  });

  it("refuses a registry with the same type and version twice", () => {
    expectContractError(
      () => createRegistry([ThingHappenedV1, ThingHappenedV1]),
      "INVALID_DEFINITION",
    );
  });
});
