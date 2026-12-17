// Spans bypass the logger, and auto-instrumentation records URLs, query
// strings and exception messages on them. This wraps the exporter so that
// nothing leaves the process unscrubbed (CLAUDE.md §5.5).
import type { Attributes } from "@opentelemetry/api";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
import { scrubText } from "./redact.ts";

/** Any query parameter may be a name, a token or a one-time code: drop them all. */
const QUERY_KEYS = new Set(["url.query"]);
const URL_KEYS = new Set(["url.full", "url.path", "http.url", "http.target"]);
/**
 * Airtel wants phone numbers without their country code, in the path. Such a
 * number looks like any other, so a path keeps none: our own ids are UUIDs.
 */
const NUMBER_IN_PATH = /\/\d{7,}(?=\/|$)/g;

function scrubAttributes(attributes: Attributes): Attributes {
  const out: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (QUERY_KEYS.has(key)) continue;
    if (typeof value === "string") {
      out[key] = scrubText(
        URL_KEYS.has(key)
          ? value.replace(/\?.*$/s, "").replace(NUMBER_IN_PATH, "/[REDACTED:number]")
          : value,
      );
    } else if (Array.isArray(value)) {
      out[key] = value.map((item: unknown) => (typeof item === "string" ? scrubText(item) : item));
    } else {
      out[key] = value;
    }
  }
  return out;
}

function scrubSpan(span: ReadableSpan): ReadableSpan {
  return {
    name: scrubText(span.name),
    kind: span.kind,
    spanContext: () => span.spanContext(),
    ...(span.parentSpanContext === undefined ? {} : { parentSpanContext: span.parentSpanContext }),
    startTime: span.startTime,
    endTime: span.endTime,
    status: {
      ...span.status,
      ...(span.status.message === undefined ? {} : { message: scrubText(span.status.message) }),
    },
    attributes: scrubAttributes(span.attributes),
    links: span.links.map((link) => ({
      ...link,
      ...(link.attributes === undefined ? {} : { attributes: scrubAttributes(link.attributes) }),
    })),
    events: span.events.map((event) => ({
      ...event,
      name: scrubText(event.name),
      ...(event.attributes === undefined ? {} : { attributes: scrubAttributes(event.attributes) }),
    })),
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

export function scrubbingExporter(exporter: SpanExporter): SpanExporter {
  return {
    export: (spans, done) => {
      exporter.export(spans.map(scrubSpan), done);
    },
    shutdown: () => exporter.shutdown(),
    forceFlush: () => exporter.forceFlush?.() ?? Promise.resolve(),
  };
}
