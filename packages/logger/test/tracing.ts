// Registers a real OpenTelemetry tracer provider with an in-memory exporter.
// Used by the tests and by the child-process fixture.
import { context, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";

export const exporter = new InMemorySpanExporter();

// OpenTelemetry keeps its globals on globalThis; clear any earlier registration
// (another test file in the same worker) so this one takes effect.
trace.disable();
context.disable();
propagation.disable();

const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
trace.setGlobalTracerProvider(provider);
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
propagation.setGlobalPropagator(new W3CTraceContextPropagator());

export const tracer = trace.getTracer("uplifta-test");
