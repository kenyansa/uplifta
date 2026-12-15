// The lifecycle of a real service process: start, signals, crashes, traces.
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import "@uplifta/test-utils";
import { afterAll, afterEach, beforeAll, describe, expect, inject, it } from "vitest";

interface Running {
  child: ChildProcess;
  url: string;
  lines: Record<string, unknown>[];
  exited: Promise<number | null>;
}

const otlp: { path: string; body: string }[] = [];
let collector: Server;
let collectorUrl: string;
const children: ChildProcess[] = [];

beforeAll(async () => {
  collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      otlp.push({ path: req.url ?? "", body: Buffer.concat(chunks).toString() });
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((r) => collector.listen(0, "127.0.0.1", r));
  const address = collector.address();
  collectorUrl = `http://127.0.0.1:${String(typeof address === "object" ? address?.port : 0)}`;
});
afterAll(() => {
  collector.closeAllConnections();
  collector.close();
});
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

/** Starts the fixture; resolves once it listens, or has exited. */
async function launch(mode = ""): Promise<Running> {
  const child = spawn(
    process.execPath,
    [
      "--conditions=@uplifta/source",
      new URL("./fixtures/service-process.ts", import.meta.url).pathname,
    ],
    {
      env: {
        ...process.env,
        PG_URL: inject("pgUrl"),
        MODE: mode,
        OTEL_EXPORTER_OTLP_ENDPOINT: collectorUrl,
        LOG_LEVEL: "info",
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  children.push(child);
  const lines: Record<string, unknown>[] = [];
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  let pending = "";
  const url = await new Promise<string>((resolve) => {
    child.stdout.on("data", (chunk: Buffer) => {
      const parts = (pending + chunk.toString()).split("\n");
      pending = parts.pop() ?? "";
      for (const part of parts) {
        const line = JSON.parse(part) as Record<string, unknown>;
        lines.push(line);
        if (line["msg"] === "service started") resolve(String(line["url"]));
      }
    });
    void exited.then(() => {
      resolve("");
    });
  });
  return { child, url, lines, exited };
}

describe("shutdown", () => {
  it("on SIGTERM finishes the request in hand, closes resources in reverse, exits 0", async () => {
    const service = await launch();
    const slow = fetch(`${service.url}/slow`);
    await new Promise((r) => setTimeout(r, 200));
    service.child.kill("SIGTERM");
    expect(await (await slow).json()).toEqual({ n: 1 });
    expect(await service.exited).toBe(0);
    const closed = service.lines.filter((l) => l["msg"] === "closed").map((l) => l["resource"]);
    expect(service.lines.map((l) => l["msg"])).not.toContain("");
    expect(service.lines[0]).toMatchObject({ msg: "service started" });
    expect(closed).toEqual(["http", "worker", "postgres"]);
    expect(service.lines.at(-1)).toMatchObject({ msg: "service stopped", code: 0 });
    await expect(fetch(`${service.url}/health`)).rejects.toThrow();
  });

  it("gives up after the deadline when something will not close, and exits 1", async () => {
    const service = await launch("hang");
    service.child.kill("SIGTERM");
    expect(await service.exited).toBe(1);
    expect(service.lines.at(-1)).toMatchObject({ level: "fatal", waiting_for: "worker" });
  });

  it("exits 1 when it cannot start, after closing what was opened", async () => {
    const service = await launch("fail-start");
    expect(await service.exited).toBe(1);
    expect(service.lines.map((l) => l["msg"])).toContain("service failed to start");
    expect(service.lines.filter((l) => l["msg"] === "closed")).toHaveLength(2);
  });

  it("on an uncaught error logs it, shuts down cleanly and exits 1", async () => {
    const service = await launch();
    await fetch(`${service.url}/crash`);
    expect(await service.exited).toBe(1);
    expect(service.lines.find((l) => l["level"] === "fatal")).toMatchObject({
      err: { message: "bug outside a request" },
    });
  });
});

describe("tracing", () => {
  it("joins the caller's trace, names the span by route, and traces its queries", async () => {
    const service = await launch();
    otlp.length = 0;
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const response = await fetch(`${service.url}/query/jane-doe?otp=991122`, {
      headers: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` },
    });
    expect(await response.json()).toEqual({ n: 42 });
    await fetch(`${service.url}/health`);
    service.child.kill("SIGTERM");
    await service.exited;

    const spans = otlp
      .filter((r) => r.path === "/v1/traces")
      .flatMap(
        (r) =>
          (
            JSON.parse(r.body) as {
              resourceSpans: { scopeSpans: { spans: { name: string; traceId: string }[] }[] }[];
            }
          ).resourceSpans,
      )
      .flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
    const names = spans.map((s) => s.name);
    expect(names).toContain("GET /query/:id");
    expect(names.some((n) => n.startsWith("pg.query"))).toBe(true);
    // Everything belongs to the caller's trace: no noise from health checks
    // or from queries made outside a request (such as the outbox relay's polls).
    expect(new Set(spans.map((s) => s.traceId))).toEqual(new Set([traceId]));
    expect(otlp.map((r) => r.body).join()).not.toContain("991122");

    const entry = service.lines.find((l) => l["msg"] === "request completed");
    expect(entry?.["trace_id"]).toBe(traceId);
  });
});
