// OpenTelemetry setup for a service (CLAUDE.md §4, §5.6). Call startTelemetry
// first thing in a service's entry point, before importing anything that
// should be instrumented, and await shutdown() on exit so spans are flushed.
//
// Traces and logs go over OTLP/HTTP to the local collector
// (infra/docker-compose.yml), which forwards them to Tempo and Loki. Spans are
// scrubbed of PII on the way out; log lines already are. W3C trace context is the propagation format,
// matching ./propagation.ts.
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { NodeSDK, type NodeSDKConfiguration } from "@opentelemetry/sdk-node";
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from "@opentelemetry/semantic-conventions";
import { scrubbingExporter } from "./scrub-spans.ts";

export interface TelemetryOptions {
  /** The service name, e.g. `ledger-svc`. Shown in Tempo and Grafana. */
  service: string;
  version?: string;
  /** Defaults to NODE_ENV, then `development`. */
  environment?: string;
  /** OTLP/HTTP base URL. Defaults to OTEL_EXPORTER_OTLP_ENDPOINT, then the local collector. */
  endpoint?: string;
  /** Auto-instrumentations (http, pg, ...), added by the service template. */
  instrumentations?: NodeSDKConfiguration["instrumentations"];
}

export interface Telemetry {
  /** Flushes pending spans and logs, and stops the SDK. */
  shutdown(): Promise<void>;
}

const LOCAL_COLLECTOR = "http://127.0.0.1:4318";

export function startTelemetry(options: TelemetryOptions): Telemetry {
  if (process.env["OTEL_SDK_DISABLED"] === "true") {
    return { shutdown: () => Promise.resolve() };
  }
  const endpoint = (
    options.endpoint ??
    process.env["OTEL_EXPORTER_OTLP_ENDPOINT"] ??
    LOCAL_COLLECTOR
  ).replace(/\/+$/, "");

  const sdk = new NodeSDK({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: options.service,
      [ATTR_SERVICE_VERSION]: options.version ?? "0.0.0",
      "deployment.environment.name":
        options.environment ?? process.env["NODE_ENV"] ?? "development",
    }),
    traceExporter: scrubbingExporter(new OTLPTraceExporter({ url: `${endpoint}/v1/traces` })),
    logRecordProcessors: [
      new BatchLogRecordProcessor({
        exporter: new OTLPLogExporter({ url: `${endpoint}/v1/logs` }),
        scheduledDelayMillis: 1000,
      }),
    ],
    contextManager: new AsyncLocalStorageContextManager(),
    textMapPropagator: new W3CTraceContextPropagator(),
    instrumentations: options.instrumentations ?? [],
  });
  sdk.start();
  return { shutdown: () => sdk.shutdown() };
}
