import { createServer, type Server } from "node:http";
import { context, propagation, trace } from "@opentelemetry/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTelemetry } from "../src/telemetry.ts";

// A fake OTLP/HTTP receiver standing in for the collector.
const received: { path: string; body: string }[] = [];
let server: Server;
let endpoint = "";

beforeAll(async () => {
  trace.disable();
  context.disable();
  propagation.disable();
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ path: req.url ?? "", body: Buffer.concat(chunks).toString("latin1") });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  endpoint = `http://127.0.0.1:${String(typeof address === "object" ? address?.port : 0)}`;
});

afterAll(() => {
  server.close();
  trace.disable();
  context.disable();
  propagation.disable();
});

describe("startTelemetry", () => {
  it("exports spans over OTLP/HTTP with the service name, and flushes on shutdown", async () => {
    const telemetry = startTelemetry({ service: "telemetry-test-svc", endpoint });
    const tracer = trace.getTracer("test");
    let traceId = "";
    tracer.startActiveSpan("payout.dispatch", (span) => {
      traceId = span.spanContext().traceId;
      span.end();
    });
    await telemetry.shutdown();

    const traces = received.filter((r) => r.path === "/v1/traces");
    expect(traces.length).toBeGreaterThan(0);
    const body = traces.map((r) => r.body).join("");
    expect(body).toContain("telemetry-test-svc");
    expect(body).toContain("payout.dispatch");
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it("sends no metrics (Prometheus scrapes /metrics), and no logs when none are written", () => {
    expect(new Set(received.map((r) => r.path))).toEqual(new Set(["/v1/traces"]));
  });

  it("does nothing when OTEL_SDK_DISABLED=true", async () => {
    process.env["OTEL_SDK_DISABLED"] = "true";
    try {
      const before = received.length;
      const telemetry = startTelemetry({ service: "disabled-svc", endpoint });
      trace.getTracer("t").startSpan("x").end();
      await telemetry.shutdown();
      expect(received.length).toBe(before);
    } finally {
      delete process.env["OTEL_SDK_DISABLED"];
    }
  });
});
