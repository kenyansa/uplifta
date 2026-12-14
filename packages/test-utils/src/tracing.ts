// A real OpenTelemetry tracer provider with an in-memory exporter, for tests
// that check a trace crosses a process or a broker.
import { context, propagation, trace, type Tracer } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";

export interface TestTracing {
  tracer: Tracer;
  exporter: InMemorySpanExporter;
  /** Flushes and unregisters, so the next test file starts clean. */
  shutdown(): Promise<void>;
}

export function registerTestTracing(): TestTracing {
  // OpenTelemetry keeps its globals on globalThis; clear earlier registrations.
  trace.disable();
  context.disable();
  propagation.disable();
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  return {
    tracer: trace.getTracer("uplifta-test"),
    exporter,
    shutdown: async () => {
      await provider.shutdown();
      trace.disable();
      context.disable();
      propagation.disable();
    },
  };
}
