// JSON Schema for each event version: the contract for consumers that do not
// use TypeScript, and the published record of each version (see README).
import { z } from "zod";
import type { EventDefinition } from "./event.ts";

/** `donation.succeeded.v1.schema.json` */
export function schemaFileName(definition: EventDefinition): string {
  return `${definition.type}.v${String(definition.version)}.schema.json`;
}

/**
 * The JSON Schema (draft 2020-12) of an event's wire form: what is on the
 * topic, with money as strings. Refinements that JSON Schema cannot express
 * (balanced ledger lines, non-zero trace ids) are checked by the Zod schema.
 */
export function eventJsonSchema(definition: EventDefinition): Record<string, unknown> {
  const body = z.toJSONSchema(definition.schema, {
    io: "input",
    target: "draft-2020-12",
    unrepresentable: "throw",
  }) as Record<string, unknown>;
  const { $schema, ...rest } = body;
  return {
    $schema,
    $id: `urn:uplifta:event:${definition.type}:v${String(definition.version)}`,
    title: `${definition.type} v${String(definition.version)}`,
    "x-topic": definition.topic,
    ...rest,
  };
}

/** The schema as published: two-space JSON with a final newline. */
export function renderSchema(definition: EventDefinition): string {
  return `${JSON.stringify(eventJsonSchema(definition), null, 2)}\n`;
}
