// A test's own Prometheus reaches what runs on the host, and runs the stack's alerts.
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startPrometheus, type TestPrometheus } from "../src/prometheus.ts";

// A service that has paid somebody twice.
const server = createServer((_request, response) => {
  response.setHeader("content-type", "text/plain; version=0.0.4");
  response.end('payout_paid_more_than_once{service="payout-svc"} 1\n');
});
let prometheus: TestPrometheus;
const from = new Date();

beforeAll(async () => {
  // On every address: on Linux, a container reaches the host by the bridge's.
  server.listen(0, "0.0.0.0");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  prometheus = await startPrometheus([{ job: "payout-svc", address: `127.0.0.1:${String(port)}` }]);
});
afterAll(async () => {
  await prometheus.stop();
  server.close();
});

describe("a test's own Prometheus", () => {
  it("scrapes the host, and fires the stack's alerts", async () => {
    await vi.waitFor(
      async () => {
        expect(await prometheus.fired(from)).toContainEqual({
          alertname: "DoublePayment",
          severity: "critical",
          service: "payout-svc",
          instance: expect.stringContaining("host.docker.internal") as string,
          job: "payout-svc",
        });
      },
      { timeout: 30_000, interval: 1000 },
    );
    // A range shorter than a step is still looked at now, not only at its start.
    const [series] = await prometheus.queryRange("payout_paid_more_than_once", from, 3600);
    expect(series?.values.at(-1)?.[1]).toBe("1");
  });
});
