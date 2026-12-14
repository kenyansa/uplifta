// A separate process that continues a trace from incoming headers.
//   node continue-trace.ts http           serve one HTTP request, reply with span info
//   node continue-trace.ts kafka|amqp     read {"headers": ...} on stdin, print span info
// Buffers arrive as {"type":"Buffer","data":[...]} and are revived, the way a
// Kafka or AMQP client would hand them over.
import { createServer } from "node:http";
import type { Context } from "@opentelemetry/api";
import {
  contextFromAmqpHeaders,
  contextFromHttpHeaders,
  contextFromKafkaHeaders,
} from "../../src/index.ts";
import { exporter, tracer } from "../tracing.ts";

function continueTrace(parent: Context): string {
  tracer.startActiveSpan("consume", {}, parent, (span) => {
    span.end();
  });
  const [finished] = exporter.getFinishedSpans();
  return JSON.stringify({
    pid: process.pid,
    traceId: finished?.spanContext().traceId,
    spanId: finished?.spanContext().spanId,
    parentSpanId: finished?.parentSpanContext?.spanId,
  });
}

function revive(_key: string, value: unknown): unknown {
  const v = value as { type?: unknown; data?: unknown } | null;
  return v?.type === "Buffer" && Array.isArray(v.data) ? Buffer.from(v.data as number[]) : value;
}

const mode = process.argv[2];

if (mode === "http") {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(continueTrace(contextFromHttpHeaders(req.headers)));
    server.close();
  });
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    process.stdout.write(
      `${JSON.stringify({ port: typeof address === "object" ? address?.port : 0 })}\n`,
    );
  });
} else {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => (input += chunk));
  process.stdin.on("end", () => {
    const { headers } = JSON.parse(input, revive) as { headers: Record<string, unknown> };
    const parent =
      mode === "kafka"
        ? contextFromKafkaHeaders(headers as Record<string, Buffer>)
        : contextFromAmqpHeaders(headers);
    process.stdout.write(`${continueTrace(parent)}\n`);
  });
}
