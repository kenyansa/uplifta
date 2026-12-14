// The event envelope (CLAUDE.md §12) and how events are defined, produced and
// parsed. Every event is the same envelope around a versioned payload.
import { z } from "zod";
import { findSensitiveKeys } from "./pii.ts";
import { uuidV7 } from "./uuid.ts";
import { serviceName, traceId, utcTimestamp, uuidV7String } from "./wire.ts";

/** Kafka topics (CLAUDE.md §12). */
export const TOPICS = [
  "donation.events",
  "ledger.entries",
  "allocation.events",
  "registry.beneficiary.events",
  "field.sync.events",
  "payout.batch.events",
  "payout.transfer.events",
  "risk.decisions",
  "recon.exceptions",
  "grievance.events",
  "audit.events",
] as const;
export type Topic = (typeof TOPICS)[number];

export type ContractErrorCode =
  "INVALID_EVENT" | "UNKNOWN_EVENT" | "INVALID_DEFINITION" | "PII_FIELD";

export class ContractError extends Error {
  readonly code: ContractErrorCode;
  /** One line per problem, e.g. `payload.amount.amount_minor: expected string`. */
  readonly issues: readonly string[];

  constructor(code: ContractErrorCode, message: string, issues: readonly string[] = []) {
    super(issues.length > 0 ? `${message}: ${issues.join("; ")}` : message);
    this.name = "ContractError";
    this.code = code;
    this.issues = issues;
  }
}

function describeIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.map(String).join(".");
    return path === "" ? issue.message : `${path}: ${issue.message}`;
  });
}

function envelope<T extends string, V extends number, P extends z.ZodType>(
  type: T,
  version: V,
  payload: P,
) {
  return z.strictObject({
    event_id: uuidV7String,
    type: z.literal(type),
    version: z.literal(version),
    occurred_at: utcTimestamp,
    producer: serviceName,
    trace_id: traceId,
    aggregate_id: z.string().min(1).max(200),
    aggregate_version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    payload,
  });
}

export interface EventDefinition<
  T extends string = string,
  V extends number = number,
  P extends z.ZodType = z.ZodType,
> {
  readonly type: T;
  readonly version: V;
  readonly topic: Topic;
  readonly payload: P;
  /** The whole envelope, with `type` and `version` fixed. */
  readonly schema: ReturnType<typeof envelope<T, V, P>>;
}

/** An event as services see it: money decoded to Money. */
export type EventOf<D extends EventDefinition> = D extends unknown ? z.output<D["schema"]> : never;

/** An event as it travels: JSON-safe, money as strings. */
export type WireEventOf<D extends EventDefinition> = D extends unknown
  ? z.input<D["schema"]>
  : never;

const EVENT_TYPE = /^[a-z][a-z_]*(?:\.[a-z][a-z_]*)+$/;

/** Field path from a JSON Schema path: `properties.donor.properties.email` -> `donor.email`. */
function fieldPath(schemaPath: string): string {
  return schemaPath
    .replace(/(^|\.)properties\./g, "$1")
    .replace(/\.items(?=\.|$)/g, "[]")
    .replace(/\.(anyOf|oneOf|allOf)\[\d+\]/g, "")
    .replace(/\.\[\]/g, "[]")
    .replace(/\[\]\./g, "[].");
}

/** Paths of objects in a JSON Schema that accept unknown keys. */
function looseObjects(node: unknown, path = ""): string[] {
  if (node === null || typeof node !== "object") return [];
  if (Array.isArray(node))
    return node.flatMap((item, i) => looseObjects(item, `${path}[${String(i)}]`));
  const schema = node as Record<string, unknown>;
  const found: string[] = [];
  if (schema["type"] === "object" && schema["additionalProperties"] !== false) {
    found.push(fieldPath(path) || "(payload)");
  }
  for (const [key, child] of Object.entries(schema)) {
    if (key === "additionalProperties") continue;
    found.push(...looseObjects(child, path === "" ? key : `${path}.${key}`));
  }
  return found;
}

/**
 * Defines one version of one event. Refuses, at definition time:
 * - a payload field whose name is PII (§5.5): payloads carry vault tokens;
 * - any object that is not strict: unknown fields, PII among them, would slip through;
 * - a malformed type, version or topic.
 */
export function defineEvent<
  const T extends string,
  const V extends number,
  P extends z.ZodType,
>(definition: { type: T; version: V; topic: Topic; payload: P }): EventDefinition<T, V, P> {
  const { type, version, topic, payload } = definition;
  if (!EVENT_TYPE.test(type)) {
    throw new ContractError(
      "INVALID_DEFINITION",
      `Event type must look like "donation.succeeded": ${type}`,
    );
  }
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new ContractError(
      "INVALID_DEFINITION",
      `Event version must be a whole number from 1: ${String(version)}`,
    );
  }
  if (!(TOPICS as readonly string[]).includes(topic)) {
    throw new ContractError("INVALID_DEFINITION", `Unknown topic: ${topic}`);
  }

  const json = z.toJSONSchema(payload, { io: "input", unrepresentable: "any" });
  if (json.type !== "object") {
    throw new ContractError(
      "INVALID_DEFINITION",
      `${type} v${String(version)}: payload must be an object`,
    );
  }
  const pii = findSensitiveKeys(json.properties ?? {}).map((path) =>
    fieldPath(`properties.${path}`),
  );
  if (pii.length > 0) {
    throw new ContractError(
      "PII_FIELD",
      `${type} v${String(version)} has PII field names; carry vault tokens (e.g. phone_token) instead`,
      pii,
    );
  }
  const loose = looseObjects(json);
  if (loose.length > 0) {
    throw new ContractError(
      "INVALID_DEFINITION",
      `${type} v${String(version)}: use z.strictObject, never open objects or records`,
      loose,
    );
  }

  return Object.freeze({ type, version, topic, payload, schema: envelope(type, version, payload) });
}

/** The fields a producer supplies; the rest are filled in by createEvent. */
export type NewEventFields<D extends EventDefinition> = Omit<
  EventOf<D>,
  "event_id" | "type" | "version" | "occurred_at"
> & { occurred_at?: string };

/**
 * Builds and validates a new event: a UUIDv7 event_id, `occurred_at` now
 * (unless given) and the definition's type and version.
 */
export function createEvent<D extends EventDefinition>(
  definition: D,
  fields: NewEventFields<D>,
): EventOf<D> {
  const candidate = {
    event_id: uuidV7(),
    type: definition.type,
    version: definition.version,
    occurred_at: new Date().toISOString(),
    ...fields,
  };
  try {
    // Encode then decode: validates both directions, and returns a clean copy.
    const wire: unknown = z.encode(definition.schema, candidate as never);
    return z.decode(definition.schema, wire as never) as EventOf<D>;
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new ContractError(
        "INVALID_EVENT",
        `Invalid ${definition.type} v${String(definition.version)}`,
        describeIssues(error),
      );
    }
    throw error;
  }
}

/** The JSON-safe wire form of an event, ready for JSON.stringify and the outbox. */
export function encodeEvent<D extends EventDefinition>(
  definition: D,
  event: EventOf<D>,
): WireEventOf<D> {
  try {
    return z.encode(definition.schema, event as never) as WireEventOf<D>;
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new ContractError(
        "INVALID_EVENT",
        `Invalid ${definition.type} v${String(definition.version)}`,
        describeIssues(error),
      );
    }
    throw error;
  }
}

const header = z.object({ type: z.string(), version: z.number() });

export interface EventRegistry<D extends EventDefinition> {
  readonly definitions: readonly D[];
  /** Finds the definition for a type and version, if known. */
  find(type: string, version: number): D | undefined;
  /** Validates and decodes an incoming event. Throws ContractError. */
  parse(input: unknown): EventOf<D>;
}

/**
 * Version rules a registry enforces: versions of a type run 1, 2, 3 with no
 * gaps (an old version is never dropped while its events may sit in Kafka),
 * and all versions of a type share one topic (consumers subscribe by topic).
 * The JSON Schema test adds: a published version's schema never changes.
 */
function checkVersionRules(definitions: readonly EventDefinition[]): void {
  const byType = new Map<string, EventDefinition[]>();
  for (const definition of definitions) {
    byType.set(definition.type, [...(byType.get(definition.type) ?? []), definition]);
  }
  for (const [type, versions] of byType) {
    const numbers = versions.map((d) => d.version).sort((a, b) => a - b);
    if (numbers.some((n, i) => n !== i + 1)) {
      throw new ContractError(
        "INVALID_DEFINITION",
        `${type}: versions must run from 1 with no gaps, got ${numbers.join(", ")}`,
      );
    }
    const topics = new Set(versions.map((d) => d.topic));
    if (topics.size > 1) {
      throw new ContractError(
        "INVALID_DEFINITION",
        `${type}: every version must use the same topic, got ${[...topics].join(", ")}`,
      );
    }
  }
}

/** A set of known events. Refuses the same type and version twice. */
export function createRegistry<const D extends EventDefinition>(
  definitions: readonly D[],
): EventRegistry<D> {
  const byKey = new Map<string, D>();
  for (const definition of definitions) {
    const key = `${definition.type}@${String(definition.version)}`;
    if (byKey.has(key)) {
      throw new ContractError("INVALID_DEFINITION", `Duplicate event definition: ${key}`);
    }
    byKey.set(key, definition);
  }
  checkVersionRules(definitions);
  const find = (type: string, version: number) => byKey.get(`${type}@${String(version)}`);

  return {
    definitions,
    find,
    parse(input) {
      const head = header.safeParse(input);
      if (!head.success) {
        throw new ContractError("INVALID_EVENT", "Not an event", describeIssues(head.error));
      }
      const definition = find(head.data.type, head.data.version);
      if (!definition) {
        throw new ContractError(
          "UNKNOWN_EVENT",
          `Unknown event ${head.data.type} v${String(head.data.version)}`,
        );
      }
      const result = definition.schema.safeParse(input);
      if (!result.success) {
        throw new ContractError(
          "INVALID_EVENT",
          `Invalid ${definition.type} v${String(definition.version)}`,
          describeIssues(result.error),
        );
      }
      return result.data as EventOf<D>;
    },
  };
}
