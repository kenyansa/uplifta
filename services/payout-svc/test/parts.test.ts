import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { uuidV7 } from "@uplifta/contracts";
import { convert, fxRate, money, subtract, sum } from "@uplifta/money";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { Refusal } from "../src/http.ts";
import { httpLedger, httpRegistry, httpRisk } from "../src/peers.ts";
import { secondApproverAbove } from "../src/server.ts";
import { costOf } from "../src/steps.ts";

it("shares a batch's cost so that every transfer can be settled (§5.1)", () => {
  const some = fc.bigInt({ min: 1n, max: 10_000_000n });
  fc.assert(
    fc.property(some, fc.integer({ min: 1, max: 300 }), some, some, (minor, count, n, d) => {
      const rate = fxRate({ id: "r", from: "KES", to: "USD", numerator: n, denominator: d });
      const amount = money(minor, "KES");
      const { total, fundTotal, shares } = costOf(amount, count, rate);
      expect(total.amount).toBe(minor * BigInt(count));
      expect(sum(shares, "USD")).toEqual(fundTotal);
      const worth = convert(amount, rate).converted;
      for (const share of shares) {
        const off = subtract(share, worth).amount;
        expect(off >= -1n && off <= 1n).toBe(true);
      }
    }),
  );
});

describe("the second approver's threshold", () => {
  const name = "PAYOUT_SECOND_APPROVER_ABOVE_USD";
  afterEach(() => {
    Reflect.deleteProperty(process.env, name);
  });
  it("is set in dollars, and a mistake in it stops the service", () => {
    expect(secondApproverAbove()).toEqual(money(60_000n, "USD"));
    process.env[name] = "2500.50";
    expect(secondApproverAbove()).toEqual(money(250_050n, "USD"));
    for (const wrong of ["lots", "-5", "1.234", "1,000"]) {
      process.env[name] = wrong;
      expect(() => secondApproverAbove(), wrong).toThrow();
    }
  });
});

describe("the calls to the other services", () => {
  async function answering<T>(status: number, body: unknown, ask: (baseUrl: string) => Promise<T>) {
    const heard: { request: IncomingMessage; body: string }[] = [];
    const server = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk: Buffer) => (text += chunk.toString()));
      request.on("end", () => {
        heard.push({ request, body: text });
        response
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify(body));
      });
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    try {
      const result = await ask(`http://127.0.0.1:${String(port)}`);
      return { result, request: heard[0]?.request, body: heard[0]?.body ?? "" };
    } finally {
      server.close();
    }
  }
  const token = () => Promise.resolve("t");
  const id = uuidV7();

  it("take only a clear no from the ledger for a no", async () => {
    const reserve = (baseUrl: string) =>
      httpLedger({ baseUrl, token }).reserve({ id, programmeId: id, amount: money(5n, "USD") });
    const { request, body } = await answering(201, { entry_id: id }, reserve);
    expect([request?.url, request?.headers.authorization]).toEqual(["/funds/reserve", "Bearer t"]);
    expect(JSON.parse(body)).toEqual({
      reservation_id: id,
      programme_id: id,
      amount: { amount_minor: "5", currency: "USD" },
    });
    await expect(answering(409, { code: "insufficient_funds" }, reserve)).rejects.toBeInstanceOf(
      Refusal,
    );
    for (const [status, code] of [
      [500, "insufficient_funds"],
      [503, "internal_error"],
      [401, "invalid_token"],
      [409, "posting_conflict"],
      [429, "unknown"],
    ] as const) {
      const unclear = answering(status, { code }, reserve);
      await expect(unclear, code).rejects.toThrow(`HTTP ${String(status)}`);
      await expect(unclear, code).rejects.not.toBeInstanceOf(Refusal);
    }
  });

  it("tell the ledger what was paid, and what was not", async () => {
    const amount = money(2303n, "USD");
    const settle = (baseUrl: string) =>
      httpLedger({ baseUrl, token }).settle({
        attemptId: id,
        programmeId: id,
        reserved: amount,
        rail: "mpesa-ke",
        amount: money(300_000n, "KES"),
        fxRateId: "r1",
      });
    const settled = await answering(201, { entry_id: id }, settle);
    expect([settled.request?.url, JSON.parse(settled.body)]).toEqual([
      "/funds/settle",
      {
        attempt_id: id,
        programme_id: id,
        reserved: { amount_minor: "2303", currency: "USD" },
        rail: "mpesa-ke",
        paid: { amount_minor: "300000", currency: "KES" },
        fx_rate_id: "r1",
      },
    ]);
    const release = (baseUrl: string) =>
      httpLedger({ baseUrl, token }).release({ attemptId: id, programmeId: id, amount });
    const released = await answering(200, { entry_id: id }, release);
    expect([released.request?.url, JSON.parse(released.body)]).toEqual([
      "/funds/release",
      {
        attempt_id: id,
        programme_id: id,
        amount: { amount_minor: "2303", currency: "USD" },
      },
    ]);
    const many = (baseUrl: string) =>
      httpLedger({ baseUrl, token }).settleMany({
        programmeId: id,
        rail: "mpesa-ke",
        fxRateId: "r1",
        payments: [{ attemptId: id, reserved: amount, amount: money(300_000n, "KES") }],
      });
    const together = await answering(201, { entries: [{ attempt_id: id, entry_id: id }] }, many);
    expect([together.request?.url, JSON.parse(together.body)]).toEqual([
      "/funds/settle-many",
      {
        programme_id: id,
        rail: "mpesa-ke",
        fx_rate_id: "r1",
        payments: [
          {
            attempt_id: id,
            reserved: { amount_minor: "2303", currency: "USD" },
            paid: { amount_minor: "300000", currency: "KES" },
          },
        ],
      },
    ]);
    await expect(answering(200, { entries: [] }, many)).rejects.toThrow("every payment");
    for (const ask of [settle, release, many]) {
      const refused = answering(409, { code: "posting_conflict" }, ask);
      await expect(refused).rejects.toBeInstanceOf(Refusal);
      const down = answering(503, { code: "insufficient_funds" }, ask);
      await expect(down).rejects.not.toBeInstanceOf(Refusal);
    }
  });

  it("take the rate in the direction they asked for", async () => {
    const rate = { rate_id: "r1", from: "KES", to: "USD", numerator: "4", denominator: "521" };
    const latest = (baseUrl: string) => httpLedger({ baseUrl, token }).latestRate("KES", "USD");
    const { result, request } = await answering(200, rate, latest);
    expect(request?.url).toBe("/fx-rates/latest?from=KES&to=USD");
    expect(result).toEqual({
      id: "r1",
      from: "KES",
      to: "USD",
      numerator: 4n,
      denominator: 521n,
    });
    await expect(answering(200, { ...rate, from: "USD", to: "KES" }, latest)).rejects.toThrow(
      "another rate",
    );
  });

  it("read cycles and payees from the registry", async () => {
    const wire = {
      beneficiary_id: id,
      language: "sw",
      instrument_id: id,
      rail: "mpesa-ke",
      number_token: "tok_phone_1",
      bank_code: null,
      number_changed_at: "2026-12-10T08:00:00.000Z",
    };
    const page = (baseUrl: string) => httpRegistry({ baseUrl, token }).payees(id, "x");
    const { result, request } = await answering(200, { payees: [wire], next: id }, page);
    expect(request?.url).toBe(`/cycles/${id}/payees?after=x`);
    expect(result.next).toBe(id);
    expect(result.payees[0]?.numberChangedAt).toEqual(new Date("2026-12-10T08:00:00Z"));
    const odd = { payees: [{ ...wire, rail: "cash" }], next: null };
    await expect(answering(200, odd, page)).rejects.toThrow();
    await expect(
      answering(404, { code: "cycle_not_found" }, (baseUrl) =>
        httpRegistry({ baseUrl, token }).cycle(id),
      ),
    ).rejects.toMatchObject({ code: "cycle_not_found" });
  });

  it("clear nobody without a full answer from risk-svc", async () => {
    const screen = (baseUrl: string) =>
      httpRisk({ baseUrl, token }).screen({
        screeningId: id,
        batchId: id,
        programmeId: id,
        amount: money(100n, "KES"),
        payees: [{ transferId: id, beneficiaryId: id, numberChangedAt: null }],
      });
    const held = { held: [{ transfer_id: id, rules: ["number_changed"] }] };
    expect((await answering(200, held, screen)).result).toEqual([
      { transferId: id, rules: ["number_changed"] },
    ]);
    await expect(answering(200, {}, screen)).rejects.toThrow();
    await expect(answering(503, { held: [] }, screen)).rejects.toThrow("HTTP 503");
  });
});
