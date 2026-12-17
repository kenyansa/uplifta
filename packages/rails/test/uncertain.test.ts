// Answers that the simulator never gives. The one that matters most: whatever
// is not certain must never be called failed, or somebody is paid twice (§8.3).
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PAYOUT_CURRENCY, RAILS, type Rail } from "@uplifta/contracts";
import { minorUnitScale, money } from "@uplifta/money";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { callbackBook } from "../src/callbacks.ts";
import { simulatedRail } from "../src/index.ts";
import { RailUnclear, type Destination, type PayoutRail } from "../src/types.ts";

const SECRET = "a secret for tests that is long enough";
const CALLBACKS = "http://127.0.0.1:4004/rail-callbacks";
const SIGN_IN = /oauth|\/token|getSession/;

interface Scripted {
  status: number;
  body: string;
}
let server: Server;
let baseUrl: string;
let answer: Scripted | "hang up";
let signIn: Scripted | undefined;
let signIns = 0;
let requests: string[] = [];
beforeAll(async () => {
  server = createServer((request, response) => {
    const url = request.url ?? "";
    const signingIn = SIGN_IN.test(url);
    if (signingIn) signIns++;
    else requests.push(url);
    const say = signingIn
      ? (signIn ?? {
          status: 200,
          body: JSON.stringify({
            access_token: `t${String(signIns)}`,
            expires_in: "3600",
            output_ResponseCode: "INS-0",
            output_SessionID: "s",
          }),
        })
      : answer;
    if (say === "hang up") request.socket.destroy();
    else response.writeHead(say.status, { "content-type": "application/json" }).end(say.body);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});
afterAll(() => server.close());
beforeEach(() => {
  signIn = undefined;
  signIns = 0;
  requests = [];
});

const railOf = (rail: Rail): PayoutRail =>
  simulatedRail(rail, { baseUrl, secret: SECRET, callbackBaseUrl: CALLBACKS, timeoutMs: 2000 });
const PHONES = {
  KE: "+254712345678",
  UG: "+256712345678",
  TZ: "+255712345678",
  MW: "+265912345678",
  BW: "+26771234567",
};
const orderFor = (rail: Rail) => {
  const { country, pays } = RAILS[rail];
  const currency = PAYOUT_CURRENCY[country];
  const to: Destination =
    pays === "phone" ? { phone: PHONES[country] } : { account: "0100123456", bankCode: "B1" };
  return {
    reference: randomUUID(),
    amount: money(1500n * minorUnitScale(currency), currency),
    to,
  };
};
const ONE_OF_EACH = ["mpesa-ke", "mtn-ug", "airtel-mw", "mpesa-tz", "bank-ke"] as const;
const long = () => new Date(Date.now() - 86_400_000);

describe.each(ONE_OF_EACH)("%s", (name) => {
  it.each<[string, Scripted | "hang up"]>([
    ["a dropped connection", "hang up"],
    ["an error page", { status: 502, body: "<html>Bad gateway</html>" }],
    [
      "an error of its own",
      { status: 500, body: '{"errorCode":"500.003.1001","errorMessage":"x"}' },
    ],
    ["a wrong address", { status: 404, body: "<html>Not found</html>" }],
    ["a wrong address, in JSON", { status: 404, body: '{"message":"no such route"}' }],
    ["nothing", { status: 200, body: "" }],
    ["something else", { status: 200, body: '{"hello":"world"}' }],
    ["a cut-off answer", { status: 200, body: '{"status":"fai' }],
    ["a request time-out", { status: 408, body: "{}" }],
    [
      "codes we do not know",
      {
        status: 200,
        body: JSON.stringify({
          ResponseCode: "77",
          code: "NEW_CODE",
          status: { response_code: "DP00900001000" },
          output_ResponseCode: "INS-1",
          error: "new_error",
        }),
      },
    ],
  ])("%s is unclear, for a payment and for a question", async (_what, said) => {
    answer = said;
    const rail = railOf(name);
    const sent = orderFor(name);
    await expect(rail.submit(sent)).rejects.toThrow(RailUnclear);
    await expect(rail.queryStatus({ reference: sent.reference, sentAt: long() })).rejects.toThrow(
      RailUnclear,
    );
  });

  it("errors never quote the number or the answer", async () => {
    answer = { status: 500, body: '{"message":"no 712345678 of Jane Doe"}' };
    const sent = orderFor(name);
    const error = await railOf(name)
      .submit(sent)
      .catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(RailUnclear);
    expect((error as Error).message).not.toMatch(/\d{5}|Jane/);
  });

  it("too many requests, or an expired sign-in, means it was never looked at", async () => {
    const rail = railOf(name);
    for (const status of [429, 401]) {
      answer = { status, body: "{}" };
      expect(await rail.submit(orderFor(name))).toEqual({ state: "not_sent" });
    }
  });
});

describe("signing in", () => {
  it("happens once for many payments, and again once the rail refuses the token", async () => {
    const rail = railOf("mtn-ug");
    answer = { status: 202, body: "{}" };
    await Promise.all(Array.from({ length: 20 }, () => rail.submit(orderFor("mtn-ug"))));
    expect([signIns, requests.length]).toEqual([1, 20]);
    answer = { status: 401, body: "{}" };
    await rail.submit(orderFor("mtn-ug"));
    answer = { status: 202, body: "{}" };
    await rail.submit(orderFor("mtn-ug"));
    expect(signIns).toBe(2);
  });

  it("that fails sends no payment, and is tried again", async () => {
    const rail = railOf("mpesa-ke");
    signIn = { status: 503, body: "" };
    expect(await rail.submit(orderFor("mpesa-ke"))).toEqual({ state: "not_sent" });
    expect(requests).toEqual([]);
    signIn = undefined;
    answer = { status: 200, body: '{"ResponseCode":"0"}' };
    expect(await rail.submit(orderFor("mpesa-ke"))).toEqual({ state: "pending" });
  });
});

describe("Daraja's answers to a status query", () => {
  const reference = randomUUID();
  const tell = (kind: "result" | "status" | "timeout", code: number, values: object = {}) => {
    const url = callbackBook("mpesa-ke", CALLBACKS, SECRET).address(kind, reference);
    const secret = url.split("/").at(-1) ?? "";
    return railOf("mpesa-ke").parseCallback({
      params: { kind, reference, secret },
      body: JSON.stringify({
        Result: {
          ResultCode: code,
          OriginatorConversationID: reference,
          ResultParameters: {
            ResultParameter: Object.entries(values as Record<string, unknown>).map(
              ([Key, Value]) => ({ Key, Value }),
            ),
          },
        },
      }),
    }).status;
  };

  it("the query's own failure says nothing about the payment", () => {
    expect(tell("result", 1)).toEqual({ state: "failed", code: "insufficient_float" });
    expect(() => tell("status", 1)).toThrow(RailUnclear);
    expect(() => tell("status", 17)).toThrow(RailUnclear);
  });

  it("a request that waited too long in a queue says nothing either", () => {
    expect(tell("timeout", 1)).toEqual({ state: "pending" });
  });

  it("a result we do not know is unclear, and so is paid without an amount or receipt", () => {
    expect(() => tell("result", 9999)).toThrow(RailUnclear);
    expect(() => tell("result", 0, { TransactionAmount: 1500 })).toThrow(RailUnclear);
    expect(() =>
      tell("result", 0, { TransactionAmount: "lots", TransactionReceipt: "ABC" }),
    ).toThrow(RailUnclear);
  });
});

describe("addresses", () => {
  it("are the simulator's only", () => {
    for (const other of [
      "https://sandbox.safaricom.co.ke",
      "https://api.safaricom.co.ke",
      "http://api.example.org",
      "http://10.0.0.1",
    ]) {
      const open = () =>
        simulatedRail("mpesa-ke", { baseUrl: other, secret: SECRET, callbackBaseUrl: CALLBACKS });
      expect(open, other).toThrow("simulator only");
    }
    for (const ours of [
      "http://127.0.0.1:4011",
      "http://localhost:4011",
      "http://rail-simulator:4011",
    ]) {
      simulatedRail("mpesa-ke", { baseUrl: ours, secret: SECRET, callbackBaseUrl: CALLBACKS });
    }
  });

  it("a time-out so long that a lost payment could still arrive is refused", () => {
    const open = () =>
      simulatedRail("mtn-ug", {
        baseUrl,
        secret: SECRET,
        callbackBaseUrl: CALLBACKS,
        timeoutMs: 61_000,
      });
    expect(open).toThrow("can still arrive");
  });

  it("a short secret is refused", () => {
    const open = () =>
      simulatedRail("mtn-ug", { baseUrl, secret: "short", callbackBaseUrl: CALLBACKS });
    expect(open).toThrow("too short");
  });
});
