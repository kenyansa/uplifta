import { describe, expect, it } from "vitest";
import { createLogger } from "../src/index.ts";
import { tracer } from "./tracing.ts";

function capture(service = "test-svc") {
  const lines: string[] = [];
  const logger = createLogger({
    service,
    level: "debug",
    destination: { write: (line: string) => lines.push(line) },
  });
  const records = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { logger, records };
}

describe("createLogger", () => {
  it("writes one JSON object per line with level, time, service and msg", () => {
    const { logger, records } = capture("ledger-svc");
    logger.info("posting booked");
    expect(records()).toEqual([
      {
        level: "info",
        time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) as string,
        service: "ledger-svc",
        msg: "posting booked",
      },
    ]);
  });

  it("adds trace_id and span_id from the active span", () => {
    const { logger, records } = capture();
    tracer.startActiveSpan("work", (span) => {
      logger.info("inside");
      const { traceId, spanId } = span.spanContext();
      span.end();
      expect(records()[0]).toMatchObject({ trace_id: traceId, span_id: spanId });
    });
  });

  it("has no trace fields outside a span", () => {
    const { logger, records } = capture();
    logger.info("outside");
    expect(records()[0]).not.toHaveProperty("trace_id");
  });

  it("carries child bindings such as principal_id", () => {
    const { logger, records } = capture();
    logger.child({ principal_id: "usr_123" }).info("approved");
    expect(records()[0]).toMatchObject({ principal_id: "usr_123", msg: "approved" });
  });

  describe("PII never reaches the output (PLAN 0.5)", () => {
    it("redacts a phone number and a national ID passed as fields", () => {
      const { logger, records } = capture();
      logger.info({ phone: "+254712345678", national_id: "12345678" }, "enrolled");
      const out = JSON.stringify(records());
      expect(out).not.toContain("712345678");
      expect(out).not.toContain("12345678");
      expect(records()[0]).toMatchObject({ phone: "[REDACTED]", national_id: "[REDACTED]" });
    });

    it("redacts a phone number and a national ID written into the message", () => {
      const { logger, records } = capture();
      logger.warn("name mismatch for 0712345678, NIN CM9001012345AB");
      expect(records()[0]?.["msg"]).toBe(
        "name mismatch for [REDACTED:phone], NIN [REDACTED:national_id]",
      );
    });

    it("redacts printf-style arguments", () => {
      const { logger, records } = capture();
      logger.info("sending to %s", "+256772123456");
      expect(records()[0]?.["msg"]).toBe("sending to [REDACTED:phone]");
    });

    it("redacts child bindings", () => {
      const { logger, records } = capture();
      logger.child({ msisdn: "254712345678" }).info("x");
      logger.child({ ok: 1 }).child({ phone: "0712345678" }).info("grandchild");
      expect(JSON.stringify(records())).not.toContain("712345678");
      expect(records()[0]).toMatchObject({ msisdn: "[REDACTED]" });
      expect(records()[1]).toMatchObject({ ok: 1, phone: "[REDACTED]" });
    });

    it("redacts an error's message and stack", () => {
      const { logger, records } = capture();
      logger.error(new Error("rail rejected +254712345678"));
      const out = JSON.stringify(records());
      expect(out).not.toContain("712345678");
      expect(records()[0]).toMatchObject({
        msg: "rail rejected [REDACTED:phone]",
        err: { type: "Error", message: "rail rejected [REDACTED:phone]" },
      });
    });

    it("redacts an error passed under err with a message", () => {
      const { logger, records } = capture();
      logger.error({ err: new Error("bad pin 1234 for a@b.co") }, "login failed");
      expect(JSON.stringify(records())).not.toContain("a@b.co");
      expect(records()[0]).toMatchObject({ msg: "login failed" });
    });
  });

  it("logs bigint amounts instead of throwing", () => {
    const { logger, records } = capture();
    logger.info({ amount_minor: 5000n }, "amount");
    expect(records()[0]).toMatchObject({ amount_minor: "5000" });
  });
});
