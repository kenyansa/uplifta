import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { trace } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";
import {
  contextFromAmqpHeaders,
  contextFromHttpHeaders,
  contextFromKafkaHeaders,
  currentSpanId,
  currentTraceId,
  injectAmqpHeaders,
  injectHttpHeaders,
  injectKafkaHeaders,
} from "../src/index.ts";
import { tracer } from "./tracing.ts";

const fixture = join(import.meta.dirname, "fixtures", "continue-trace.ts");

interface SpanInfo {
  pid: number;
  traceId: string;
  spanId: string;
  parentSpanId: string;
}

/** Runs `fn` inside a fresh producer span and returns that span's ids. */
async function inProducerSpan<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; traceId: string; spanId: string }> {
  return tracer.startActiveSpan("produce", async (span) => {
    try {
      const { traceId, spanId } = span.spanContext();
      return { result: await fn(), traceId, spanId };
    } finally {
      span.end();
    }
  });
}

function runChild(
  mode: string,
  stdin?: string,
): Promise<{ lines: AsyncIterator<string>; done: Promise<unknown> }> {
  const child = spawn(process.execPath, ["--conditions=@uplifta/source", fixture, mode], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  if (stdin !== undefined) child.stdin.end(stdin);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return Promise.resolve({ lines, done: once(child, "exit") });
}

async function readJson<T>(lines: AsyncIterator<string>): Promise<T> {
  const next = await lines.next();
  if (next.done === true) throw new Error("child exited without output");
  return JSON.parse(next.value) as T;
}

function asBuffers(headers: Record<string, unknown>): Record<string, Buffer> {
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key, Buffer.from(String(value))]),
  );
}

describe("a trace started here continues in another process (PLAN 0.5)", () => {
  it("over a real HTTP request", async () => {
    const { lines, done } = await runChild("http");
    const { port } = await readJson<{ port: number }>(lines);
    const {
      result: child,
      traceId,
      spanId,
    } = await inProducerSpan(async () => {
      const response = await fetch(`http://127.0.0.1:${String(port)}/`, {
        headers: injectHttpHeaders(),
      });
      return (await response.json()) as SpanInfo;
    });
    await done;
    expect(child.pid).not.toBe(process.pid);
    expect(child.traceId).toBe(traceId);
    expect(child.parentSpanId).toBe(spanId);
    expect(child.spanId).not.toBe(spanId);
  }, 20_000);

  it.each([
    // Producers may send strings; Kafka consumers always receive Buffers.
    ["kafka", () => asBuffers(injectKafkaHeaders({ "event-type": "donation.succeeded" }))],
    ["amqp", () => injectAmqpHeaders({ "x-attempt": 1 })],
  ] as const)(
    "over %s message headers",
    async (mode, inject) => {
      const {
        result: child,
        traceId,
        spanId,
      } = await inProducerSpan(async () => {
        const { lines, done } = await runChild(mode, JSON.stringify({ headers: inject() }));
        const info = await readJson<SpanInfo>(lines);
        await done;
        return info;
      });
      expect(child.pid).not.toBe(process.pid);
      expect(child.traceId).toBe(traceId);
      expect(child.parentSpanId).toBe(spanId);
    },
    20_000,
  );
});

describe("propagation helpers", () => {
  it("write a W3C traceparent header and keep existing headers", () => {
    tracer.startActiveSpan("p", (span) => {
      const { traceId, spanId } = span.spanContext();
      const headers = injectHttpHeaders({ "idempotency-key": "k1" });
      span.end();
      expect(headers["idempotency-key"]).toBe("k1");
      expect(headers["traceparent"]).toBe(`00-${traceId}-${spanId}-01`);
    });
  });

  it("do not modify the headers object passed in", () => {
    tracer.startActiveSpan("p", (span) => {
      const original = { a: "1" };
      injectHttpHeaders(original);
      injectKafkaHeaders(original);
      injectAmqpHeaders(original);
      span.end();
      expect(original).toEqual({ a: "1" });
    });
  });

  it("read HTTP headers case-insensitively and from arrays", () => {
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    for (const headers of [{ Traceparent: traceparent }, { traceparent: [traceparent] }]) {
      const ctx = contextFromHttpHeaders(headers);
      expect(trace.getSpanContext(ctx)?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    }
  });

  it("read Kafka headers given as Buffers, strings or arrays", () => {
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    for (const value of [Buffer.from(traceparent), traceparent, [Buffer.from(traceparent)]]) {
      const ctx = contextFromKafkaHeaders({ traceparent: value });
      expect(trace.getSpanContext(ctx)?.spanId).toBe("00f067aa0ba902b7");
    }
  });

  it("start a new trace when headers are missing or garbage", () => {
    for (const ctx of [
      contextFromHttpHeaders({}),
      contextFromKafkaHeaders(undefined),
      contextFromAmqpHeaders({ traceparent: "not-a-traceparent" }),
      contextFromAmqpHeaders(undefined),
    ]) {
      expect(trace.getSpanContext(ctx)).toBeUndefined();
    }
  });

  it("extract onto a clean context, not the caller's active span", () => {
    tracer.startActiveSpan("poll-loop", (span) => {
      const ctx = contextFromKafkaHeaders({});
      span.end();
      expect(trace.getSpanContext(ctx)).toBeUndefined();
    });
  });

  it("expose the current trace and span ids for event envelopes and logs", () => {
    expect(currentTraceId()).toBeUndefined();
    tracer.startActiveSpan("p", (span) => {
      expect(currentTraceId()).toBe(span.spanContext().traceId);
      expect(currentSpanId()).toBe(span.spanContext().spanId);
      span.end();
    });
  });
});
