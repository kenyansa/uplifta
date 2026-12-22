// The donation API's own time leaves out the gateway's, and keeps our screening (§13).
import { setTimeout as sleep } from "node:timers/promises";
import { createLogger } from "@uplifta/logger";
import { createApp } from "@uplifta/service";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { PaymentGateway } from "../src/gateway.ts";
import { registerDonationMetrics, timed } from "../src/metrics.ts";

const slowGateway = {
  async createIntent() {
    await sleep(400);
    return { reference: "ORDER-1" };
  },
  async confirm(gift: { screen: (payer: never) => Promise<unknown> }) {
    await sleep(300);
    await gift.screen({} as never);
    return { status: "succeeded" };
  },
} as unknown as PaymentGateway;

async function measure(work: (gateway: PaymentGateway) => Promise<unknown>) {
  const app = createApp({
    service: "donation-svc",
    version: "test",
    logger: createLogger({ service: "donation-svc", level: "silent" }),
    checks: {},
  });
  registerDonationMetrics(app);
  const { paypal } = timed({ paypal: slowGateway });
  const schema = { response: { 200: z.object({}) } };
  app.get("/work", { config: { access: "public" }, schema }, async () => {
    await sleep(50);
    await work(paypal);
    return {};
  });
  await app.ready();
  expect((await app.inject({ method: "GET", url: "/work" })).statusCode).toBe(200);
  const text = await app.metrics.getSingleMetricAsString("donation_api_own_seconds");
  await app.close();
  const sum = text
    .split("\n")
    .find(
      (line) => line.startsWith("donation_api_own_seconds_sum") && line.includes('route="/work"'),
    );
  return Number(sum?.slice(sum.lastIndexOf(" ") + 1));
}

describe("the donation API's own time", () => {
  it("leaves out the time the gateway took", async () => {
    const own = await measure((paypal) =>
      paypal.createIntent({} as Parameters<PaymentGateway["createIntent"]>[0]),
    );
    expect(own).toBeGreaterThanOrEqual(0.04);
    expect(own).toBeLessThan(0.3);
  });

  it("keeps our own screening, which the gateway calls in the middle", async () => {
    const own = await measure((paypal) =>
      paypal.confirm({
        screen: () => sleep(200).then(() => undefined),
      } as unknown as Parameters<PaymentGateway["confirm"]>[0]),
    );
    // 50 ms of the route and 200 of screening; not the gateway's 300.
    expect(own).toBeGreaterThanOrEqual(0.24);
    expect(own).toBeLessThan(0.45);
  });
});
