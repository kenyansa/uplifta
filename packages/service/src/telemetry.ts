// Import this, and start it, before anything it should instrument: in
// main.ts, start telemetry and then load the rest with `await import(...)`.
// That is why it is a separate entry point, "@uplifta/service/telemetry".
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { PgInstrumentation } from "@opentelemetry/instrumentation-pg";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";
import { startTelemetry, type Telemetry } from "@uplifta/logger/telemetry";

export type { Telemetry } from "@uplifta/logger/telemetry";

const UNTRACED = new Set(["/health", "/ready", "/metrics"]);

/** Traces incoming HTTP, outgoing HTTP and fetch, and Postgres; ships logs. */
export function startServiceTelemetry(options: { service: string; version?: string }): Telemetry {
  return startTelemetry({
    ...options,
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (request) =>
          UNTRACED.has((request.url ?? "").replace(/\?.*$/s, "")),
      }),
      new UndiciInstrumentation(),
      // Only inside a trace: the outbox relay polls several times a second,
      // and each poll would otherwise be a trace of its own.
      new PgInstrumentation({ requireParentSpan: true }),
    ],
  });
}
