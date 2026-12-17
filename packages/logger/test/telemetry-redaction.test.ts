// What leaves the process over OTLP: logs (shipped from the logger) and spans
// (scrubbed on export). Neither may carry PII or secrets (CLAUDE.md §5.5).
import { createServer, type Server } from "node:http";
import { SpanStatusCode, context, logs, propagation, trace } from "@opentelemetry/api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "../src/index.ts";
import { startTelemetry } from "../src/telemetry.ts";

interface Attribute {
  key: string;
  value: { stringValue?: string };
}
interface LogRecord {
  severityText: string;
  body: { stringValue: string };
  traceId?: string;
  attributes: Attribute[];
}

const bodies = new Map<string, string>();
let server: Server;
let traceId = "";
const lines: string[] = [];

const resetGlobals = () => {
  trace.disable();
  context.disable();
  propagation.disable();
  logs.disable();
};

beforeAll(async () => {
  resetGlobals();
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const path = req.url ?? "";
      bodies.set(path, (bodies.get(path) ?? "") + Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" ? address?.port : 0;

  const telemetry = startTelemetry({
    service: "redaction-test-svc",
    endpoint: `http://127.0.0.1:${String(port)}`,
  });
  const logger = createLogger({
    service: "redaction-test-svc",
    level: "info",
    destination: { write: (line: string) => lines.push(line) },
  });
  trace.getTracer("test").startActiveSpan("GET /beneficiaries/+254712345678", (span) => {
    traceId = span.spanContext().traceId;
    logger.info({ phone: "+254712345678", batch: "b-1" }, "paying +254712345678");
    logger.debug("below the level");
    span.setAttributes({
      "url.path": "/lookup/+254712345678",
      "url.query": "name=Jane&otp=991122",
      "url.full": "https://rail.example/v1/pay?msisdn=254712345678&key=abc",
      "http.url": `http://donation-svc/webhooks/daraja/1/cbs_${"ab12".repeat(16)}`,
      "http.target": "/airtel/standard/v1/users/798765432",
      "http.route": "/lookup/:id",
      "http.response.status_code": 200,
    });
    span.setAttribute("provider.id", "ws_CO_161220260833476708374149");
    span.recordException(new Error("no account for jane@example.org"));
    span.setStatus({ code: SpanStatusCode.ERROR, message: "failed for +254712345678" });
    span.end();
  });
  logger.error(new Error("outside any span"));
  await telemetry.shutdown();
});

afterAll(() => {
  server.close();
  resetGlobals();
});

function logRecords(): LogRecord[] {
  const body = JSON.parse(bodies.get("/v1/logs") ?? "{}") as {
    resourceLogs: { scopeLogs: { logRecords: LogRecord[] }[] }[];
  };
  return body.resourceLogs.flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords));
}

describe("logs shipped over OTLP", () => {
  it("sends each written line once, with level, message and fields", () => {
    const records = logRecords();
    expect(records.map((r) => r.severityText)).toEqual(["info", "error"]);
    expect(lines).toHaveLength(2); // still written to the normal destination
    expect(records[0]?.attributes).toContainEqual({ key: "batch", value: { stringValue: "b-1" } });
  });

  it("ships the redacted line, never the original", () => {
    expect(logRecords()[0]?.body.stringValue).toBe("paying [REDACTED:phone]");
    expect(bodies.get("/v1/logs")).not.toContain("712345678");
  });

  it("links a log to the trace it was written in", () => {
    const [inside, outside] = logRecords();
    expect(inside?.traceId).toBe(traceId);
    expect(outside?.traceId ?? "").toBe("");
  });

  it("names the service on the resource", () => {
    expect(bodies.get("/v1/logs")).toContain("redaction-test-svc");
  });
});

describe("spans exported over OTLP", () => {
  it("carry no PII in the name, attributes, status or recorded exceptions", () => {
    const body = bodies.get("/v1/traces") ?? "";
    expect(body).toContain("[REDACTED:phone]");
    expect(body).not.toContain("712345678");
    expect(body).not.toContain("jane@example.org");
  });

  it("drop query strings whole: any parameter may be a secret", () => {
    const body = bodies.get("/v1/traces") ?? "";
    expect(body).not.toContain("991122");
    expect(body).not.toContain("Jane");
    expect(body).not.toContain("key=abc");
    expect(body).toContain("https://rail.example/v1/pay");
  });

  it("carry no callback secret, nor the phone number at the end of an M-Pesa id", () => {
    const body = bodies.get("/v1/traces") ?? "";
    expect(body).toContain("/webhooks/daraja/1/[REDACTED:secret]");
    expect(body).not.toContain("ab12ab12");
    expect(body).not.toContain("708374149");
  });

  it("carry no number from a path, also without its country code", () => {
    const body = bodies.get("/v1/traces") ?? "";
    expect(body).toContain("/v1/users/[REDACTED:number]");
    expect(body).not.toContain("798765432");
  });

  it("keep everything else", () => {
    const body = bodies.get("/v1/traces") ?? "";
    expect(body).toContain("/lookup/:id");
    expect(body).toContain("http.response.status_code");
    expect(body).toContain(traceId);
  });
});
