// Ships log lines to Loki through the collector (CLAUDE.md §4, §5.6). It
// works on the line pino has just written, after redaction, so what reaches
// Loki is exactly what reached stdout. When telemetry has not been started
// the OpenTelemetry logs API is a no-op and the line is not even parsed.
import { SeverityNumber, logs, type Attributes } from "@opentelemetry/api";
import type { DestinationStream } from "pino";

const SEVERITY: Record<string, SeverityNumber> = {
  trace: SeverityNumber.TRACE,
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
  fatal: SeverityNumber.FATAL,
};

function forward(line: string): void {
  const otel = logs.getLogger("@uplifta/logger");
  if (!otel.enabled()) return;
  const record = JSON.parse(line) as Record<string, unknown>;
  const { level, time, msg } = record;
  // The service is on the OTLP resource, and the trace ids come from the
  // active context: pino writes synchronously, inside the log call.
  const skip = new Set(["level", "time", "msg", "service", "trace_id", "span_id"]);
  const severityText = typeof level === "string" ? level : "info";
  const attributes: Attributes = Object.fromEntries(
    Object.entries(record as Attributes).filter(([key]) => !skip.has(key)),
  );
  otel.emit({
    severityText,
    severityNumber: SEVERITY[severityText] ?? SeverityNumber.UNSPECIFIED,
    body: typeof msg === "string" ? msg : "",
    attributes,
    ...(typeof time === "string" ? { timestamp: new Date(time) } : {}),
  });
}

/** Writes to `destination`, then forwards the same line to OpenTelemetry. */
export function withOtelLogs(destination: DestinationStream): DestinationStream {
  const flushable = destination as DestinationStream & { flushSync?: () => void };
  return {
    write(line: string) {
      destination.write(line);
      try {
        forward(line);
      } catch {
        // Shipping a log must never break the code that wrote it; the line
        // itself is already on its normal destination.
      }
    },
    // pino calls this after a fatal log, so the last line is not lost.
    ...(flushable.flushSync === undefined
      ? {}
      : {
          flushSync: () => {
            flushable.flushSync?.();
          },
        }),
  };
}
