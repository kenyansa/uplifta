// Carries the trace across process boundaries in HTTP, Kafka and AMQP headers
// (CLAUDE.md §5.6), using the W3C `traceparent` / `tracestate` headers.
import { randomBytes } from "node:crypto";
import {
  ROOT_CONTEXT,
  context,
  isSpanContextValid,
  propagation,
  trace,
  type Context,
  type TextMapGetter,
  type TextMapSetter,
} from "@opentelemetry/api";

/** Headers as Node's http module gives them. */
export type HttpHeaders = Record<string, string | string[] | number | undefined>;

/** Kafka headers: producers may send strings; consumers receive Buffers. */
export type KafkaHeaders = Record<string, string | Buffer | (string | Buffer)[] | undefined>;

/** AMQP message `properties.headers`: values may be strings, Buffers or other AMQP types. */
export type AmqpHeaders = Record<string, unknown>;

function firstString(value: unknown): string | undefined {
  if (Array.isArray(value)) return firstString(value[0]);
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return undefined;
}

/** One getter for all three: header names compared case-insensitively. */
const getter: TextMapGetter<Record<string, unknown>> = {
  keys: (carrier) => Object.keys(carrier),
  get: (carrier, key) => {
    const name = Object.keys(carrier).find((k) => k.toLowerCase() === key);
    return name === undefined ? undefined : firstString(carrier[name]);
  },
};

const setter: TextMapSetter<Record<string, unknown>> = {
  set: (carrier, key, value) => {
    carrier[key] = value;
  },
};

function inject<T extends Record<string, unknown>>(headers: T, ctx: Context): T {
  const out: Record<string, unknown> = { ...headers };
  propagation.inject(ctx, out, setter);
  return out as T;
}

/**
 * Extracts onto a clean root context, not the caller's: a consumer's handler
 * must continue the producer's trace, not the poll loop's.
 */
function extract(headers: Record<string, unknown> | undefined): Context {
  return propagation.extract(ROOT_CONTEXT, headers ?? {}, getter);
}

/** Returns a copy of `headers` with the active trace added. */
export function injectHttpHeaders(
  headers: Record<string, string> = {},
  ctx: Context = context.active(),
): Record<string, string> {
  return inject(headers, ctx);
}

export function contextFromHttpHeaders(headers: HttpHeaders | undefined): Context {
  return extract(headers);
}

/** Returns a copy of `headers` with the active trace added (as strings). */
export function injectKafkaHeaders(
  headers: KafkaHeaders = {},
  ctx: Context = context.active(),
): KafkaHeaders {
  return inject(headers, ctx);
}

export function contextFromKafkaHeaders(headers: KafkaHeaders | undefined): Context {
  return extract(headers);
}

/** Returns a copy of `headers` with the active trace added. */
export function injectAmqpHeaders(
  headers: AmqpHeaders = {},
  ctx: Context = context.active(),
): AmqpHeaders {
  return inject(headers, ctx);
}

export function contextFromAmqpHeaders(headers: AmqpHeaders | undefined): Context {
  return extract(headers);
}

/** The active trace id, for event envelopes (§12) and logs; undefined outside a trace. */
export function currentTraceId(): string | undefined {
  const span = trace.getSpanContext(context.active());
  return span && isSpanContextValid(span) ? span.traceId : undefined;
}

/**
 * The trace id to put in an event: the current one, or a new one for work
 * that nobody requested, such as a scheduled job.
 */
export function eventTraceId(): string {
  return currentTraceId() ?? randomBytes(16).toString("hex");
}

export function currentSpanId(): string | undefined {
  const span = trace.getSpanContext(context.active());
  return span && isSpanContextValid(span) ? span.spanId : undefined;
}
