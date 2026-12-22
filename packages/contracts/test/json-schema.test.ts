import { readdirSync, readFileSync } from "node:fs";
import { money } from "@uplifta/money";
import { Ajv2020 } from "ajv/dist/2020.js";
import ajvFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ContractError,
  DonationSucceededV2,
  createEvent,
  createRegistry,
  defineEvent,
  encodeEvent,
  eventJsonSchema,
  events,
  renderSchema,
  schemaFileName,
  UUID_V7_PATTERN,
  uuidV7,
} from "../src/index.ts";

const PUBLISHED = new URL("../schemas/", import.meta.url);
const published = readdirSync(PUBLISHED)
  .filter((f) => f.endsWith(".schema.json"))
  .sort();

describe("JSON Schema export", () => {
  const [first] = events.definitions;
  if (first === undefined) throw new Error("no events registered");

  it("names files by type and version", () => {
    expect(schemaFileName(first)).toBe("donation.succeeded.v1.schema.json");
  });

  it("describes the wire form: draft 2020-12, with an id, title and topic", () => {
    const schema = eventJsonSchema(first);
    expect(schema).toMatchObject({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "urn:uplifta:event:donation.succeeded:v1",
      title: "donation.succeeded v1",
      "x-topic": "donation.events",
      additionalProperties: false,
    });
    expect(schema["required"]).toEqual([
      "event_id",
      "type",
      "version",
      "occurred_at",
      "producer",
      "trace_id",
      "aggregate_id",
      "aggregate_version",
      "payload",
    ]);
  });

  it("keeps the checks non-TypeScript consumers need: UUIDv7 ids and money as strings", () => {
    const schema = eventJsonSchema(first) as {
      properties: { event_id: unknown; payload: { properties: { amount: unknown } } };
    };
    expect(schema.properties.event_id).toEqual({ type: "string", pattern: UUID_V7_PATTERN.source });
    expect(schema.properties.payload.properties.amount).toMatchObject({
      properties: { amount_minor: { type: "string" } },
      additionalProperties: false,
    });
  });

  it("is deterministic and ends with a newline", () => {
    expect(renderSchema(first)).toBe(renderSchema(first));
    expect(renderSchema(first).endsWith("}\n")).toBe(true);
  });
});

describe("version rules", () => {
  it("rule 1: a published schema never changes; change it with a new version instead", () => {
    for (const definition of events.definitions) {
      const file = schemaFileName(definition);
      expect(published, `${file} is not published: run npm run schemas:publish`).toContain(file);
      const onDisk = readFileSync(new URL(file, PUBLISHED), "utf8");
      expect(
        renderSchema(definition),
        `${file} differs from what was published. Published versions are frozen: add v${String(definition.version + 1)} instead`,
      ).toBe(onDisk);
    }
  });

  it("rule 2: a published version stays registered, so old events in Kafka still parse", () => {
    const registered = events.definitions.map(schemaFileName).sort();
    expect(published).toEqual(registered);
  });

  const v = (version: number, topic: "audit.events" | "donation.events" = "audit.events") =>
    defineEvent({
      type: "test.versioned",
      version,
      topic,
      payload: z.strictObject({ a: z.string() }),
    });

  it("rule 3: versions of a type run from 1 with no gaps", () => {
    expect(() => createRegistry([v(1), v(2), v(3)])).not.toThrow();
    for (const set of [[v(2)], [v(1), v(3)]]) {
      expect(() => createRegistry(set)).toThrow(ContractError);
    }
  });

  it("rule 4: every version of a type is on the same topic", () => {
    expect(() => createRegistry([v(1), v(2, "donation.events")])).toThrow(
      expect.objectContaining({ code: "INVALID_DEFINITION" }),
    );
  });
});

describe("the published schemas validate real events (checked with Ajv, not Zod)", () => {
  const newAjv = () => {
    const ajv = new Ajv2020({ strict: true, allErrors: true, keywords: ["x-topic"] });
    ajvFormats.default(ajv); // CommonJS: the plugin is on .default
    return ajv;
  };

  const wire = () =>
    encodeEvent(
      DonationSucceededV2,
      createEvent(DonationSucceededV2, {
        producer: "donation-svc",
        trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
        aggregate_id: "agg-1",
        aggregate_version: 1,
        payload: {
          donation_id: uuidV7(),
          donor_id: uuidV7(),
          amount: money(5000n, "GBP"),
          gateway: "paypal",
          gateway_reference: "2FB04508RA686960W",
          method: "card",
          schedule: "one_off",
          restriction: { kind: "unrestricted" },
          receipt_number: "UPL-2026-000123",
        },
      }),
    ) as unknown as Record<string, unknown> & { payload: Record<string, unknown> };

  const validate = newAjv().compile(
    JSON.parse(
      readFileSync(new URL(schemaFileName(DonationSucceededV2), PUBLISHED), "utf8"),
    ) as object,
  );

  it("accepts an event produced by createEvent and encodeEvent", () => {
    expect(validate(JSON.parse(JSON.stringify(wire()))), JSON.stringify(validate.errors)).toBe(
      true,
    );
  });

  it("rejects a missing field, a raw PII field and money as a number", () => {
    const { trace_id: _, ...missing } = wire();
    const pii = wire();
    pii.payload["phone"] = "+254712345678";
    const number = wire();
    number.payload["amount"] = { amount_minor: 5000, currency: "GBP" };
    for (const bad of [missing, pii, number]) expect(validate(bad)).toBe(false);
  });

  // Each schema gets an Ajv of its own: about 2 s for 26 alone, over 5 s beside
  // the package's other tests on a busy machine.
  it("every published schema compiles under strict mode", () => {
    for (const file of published) {
      expect(() =>
        newAjv().compile(JSON.parse(readFileSync(new URL(file, PUBLISHED), "utf8")) as object),
      ).not.toThrow();
    }
  }, 30_000);
});
