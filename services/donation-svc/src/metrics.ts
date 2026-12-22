// The donation API's own time (§13: p95 under 300 ms, excluding the gateway).
// Each request's time, less what it spent waiting for PayPal or Daraja, is
// observed as `donation_api_own_seconds`. Our own screening, which a gateway
// calls back in the middle of a confirmation, is ours and stays counted.
import { AsyncLocalStorage } from "node:async_hooks";
import { routeOf, type App } from "@uplifta/service";
import { Histogram } from "prom-client";
import type { PaymentGateway } from "./gateway.ts";

const waited = new AsyncLocalStorage<{ seconds: number }>();

/** Time spent in `work`, added to what the current request waited for a gateway. */
async function waiting<T>(work: () => Promise<T>, sign = 1): Promise<T> {
  const store = waited.getStore();
  const start = performance.now();
  try {
    return await work();
  } finally {
    if (store !== undefined) store.seconds += (sign * (performance.now() - start)) / 1000;
  }
}

/** The same gateways, timed: every promise they return is time not ours. */
export function timed<G extends Record<string, PaymentGateway>>(gateways: G): G {
  const wrap = (gateway: PaymentGateway): PaymentGateway =>
    new Proxy(gateway, {
      get(target, key, receiver) {
        const value: unknown = Reflect.get(target, key, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (key === "confirm") {
            const [gift] = args as Parameters<PaymentGateway["confirm"]>;
            // Screening is ours: taken back out of the wait.
            const screen: typeof gift.screen = (payer) => waiting(() => gift.screen(payer), -1);
            return waiting(() => target.confirm({ ...gift, screen }));
          }
          const result: unknown = Reflect.apply(value, target, args);
          return result instanceof Promise ? waiting(() => result) : result;
        };
      },
    });
  return Object.fromEntries(
    Object.entries(gateways).map(([name, gateway]) => [name, wrap(gateway)]),
  ) as G;
}

export function registerDonationMetrics(app: App): void {
  const own = new Histogram({
    name: "donation_api_own_seconds",
    help: "Time to answer donation requests, less the time spent waiting for a payment gateway",
    labelNames: ["method", "route", "status"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 2.5, 5, 10],
    registers: [app.metrics],
  });
  app.addHook("onRequest", (_request, _reply, done) => {
    // Everything this request does from here on adds to its own store.
    waited.run({ seconds: 0 }, done);
  });
  app.addHook("onResponse", (request, reply, done) => {
    const gateway = waited.getStore()?.seconds ?? 0;
    own.observe(
      { method: request.method, route: routeOf(request), status: String(reply.statusCode) },
      Math.max(0, reply.elapsedTime / 1000 - gateway),
    );
    done();
  });
}
