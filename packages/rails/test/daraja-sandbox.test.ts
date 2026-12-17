// What Safaricom's sandbox said on 2026-12-17, word for word, and what we sent
// it. `npm run test:daraja-payouts` asks the real one.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { money } from "@uplifta/money";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { darajaSandbox } from "../src/index.ts";
import { CallbackRefused, RailUnclear, type PayoutRail } from "../src/types.ts";

type Body = Record<string, string>;
let server: Server;
let rail: PayoutRail;
let sent: { path: string; body: Body }[] = [];
let answer: { status: number; body: object };
let signIns = 0;
const ACCEPTED = { status: 200, body: { ResponseCode: "0" } };
const options = {
  consumerKey: "key",
  consumerSecret: "secret",
  initiatorName: "testapi",
  initiatorPassword: "not the real one",
  callbackBaseUrl: "https://uplifta.example/api/rail-callbacks",
};

beforeAll(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = request.url ?? "";
      const signingIn = path.startsWith("/oauth/");
      if (signingIn) signIns++;
      else sent.push({ path, body: JSON.parse(Buffer.concat(chunks).toString()) as Body });
      const { status, body } = signingIn
        ? { status: 200, body: { access_token: "t", expires_in: "3599" } }
        : answer;
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
});
afterAll(() => server.close());
beforeEach(() => {
  const { port } = server.address() as AddressInfo;
  rail = darajaSandbox({ ...options, baseUrl: `http://127.0.0.1:${String(port)}` });
  sent = [];
  signIns = 0;
  answer = ACCEPTED;
});

const order = () => ({
  reference: randomUUID(),
  amount: money(150_000n, "KES"),
  to: { phone: "+254712345678" },
});
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);

/** The address we gave for this payment, with a body sent to it. */
async function tell(kind: "result" | "status", result: (reference: string) => object) {
  const mine = order();
  await (kind === "result"
    ? rail.submit(mine)
    : rail.queryStatus({ reference: mine.reference, sentAt: ago(10) }));
  const [, secret = ""] = /\/([^/]+)$/.exec(sent.at(-1)?.body["ResultURL"] ?? "") ?? [];
  return rail.parseCallback({
    params: { kind, reference: mine.reference, secret },
    body: JSON.stringify({ Result: { ResultType: 0, ...result(mine.reference) } }),
  }).status;
}
const values = (all: Record<string, unknown>) => ({
  ResultParameters: {
    ResultParameter: Object.entries(all).map(([Key, Value]) => ({ Key, Value })),
  },
});

describe("what we send", () => {
  it("pays Safaricom's test number, whoever the money is for, and never shows the password", async () => {
    const mine = order();
    expect(await rail.submit(mine)).toEqual({ state: "pending" });
    const [{ path, body } = { path: "", body: {} }] = sent;
    expect(path).toBe("/mpesa/b2c/v3/paymentrequest");
    expect(body).toMatchObject({
      OriginatorConversationID: mine.reference,
      Amount: "1500",
      PartyA: "600992",
      PartyB: "254708374149",
      ResultURL: expect.stringMatching(
        `^https://uplifta.example/api/rail-callbacks/mpesa-ke/result/${mine.reference}/cbs_`,
      ) as string,
    });
    expect(JSON.stringify(sent)).not.toMatch(/712345678|not the real one/);
    expect(Buffer.from(body["SecurityCredential"] ?? "", "base64")).toHaveLength(256);
  });

  it("asks with the name the query has for our reference", async () => {
    const { reference } = order();
    expect(await rail.queryStatus({ reference, sentAt: ago(10) })).toEqual({ state: "asked" });
    expect(sent[0]?.path).toBe("/mpesa/transactionstatus/v1/query");
    expect(sent[0]?.body["OriginalConversationID"]).toBe(reference);
    expect(sent[0]?.body).not.toHaveProperty("OriginatorConversationID");
  });

  it("only goes to Safaricom's sandbox, and is only called back over https", () => {
    const at = (baseUrl: string) => () => darajaSandbox({ ...options, baseUrl });
    expect(at("https://api.safaricom.co.ke")).toThrow("sandboxes");
    expect(at("http://sandbox.safaricom.co.ke")).toThrow("sandboxes");
    expect(() => darajaSandbox({ ...options, callbackBaseUrl: "http://127.0.0.1:4000" })).toThrow(
      "https",
    );
    darajaSandbox(options);
  });
});

describe("its answer to a payment", () => {
  it("sent before: how that one went is what counts", async () => {
    answer = {
      status: 500,
      body: { errorCode: "500.002.1001", errorMessage: "Duplicate OriginatorConversationID." },
    };
    expect(await rail.submit(order())).toEqual({ state: "pending" });
  });

  it("out of service is unclear", async () => {
    answer = {
      status: 500,
      body: {
        requestId: "{OCID}",
        errorCode: "500.001.1001",
        errorMessage: "Service is temporarily unavailable. Please try again later",
      },
    };
    await expect(rail.submit(order())).rejects.toThrow(RailUnclear);
  });

  it.each([
    [401, "401.002.01"],
    [404, "404.001.03"],
  ])("HTTP %i, an expired token: not sent, and we sign in again", async (status, errorCode) => {
    answer = { status, body: { errorCode, errorMessage: "Invalid Access Token" } };
    expect(await rail.submit(order())).toEqual({ state: "not_sent" });
    answer = ACCEPTED;
    expect(await rail.submit(order())).toEqual({ state: "pending" });
    expect(signIns).toBe(2);
  });
});

describe("how a payment ended", () => {
  it("paid, with the receipt, the amount and whose account it is", async () => {
    const status = await tell("result", (reference) => ({
      ResultCode: 0,
      ResultDesc: "The service request is processed successfully.",
      OriginatorConversationID: reference,
      ConversationID: "AG_20261217_010010030riuzv9cpkud",
      TransactionID: "ULH030GXCK",
      ...values({
        TransactionAmount: 10,
        TransactionReceipt: "ULH030GXCK",
        ReceiverPartyPublicName: "254708374149 - John Doe",
        TransactionCompletedDateTime: "17.12.2026 12:50:29",
        B2CUtilityAccountAvailableFunds: 2597705.91,
        B2CRecipientIsRegisteredCustomer: "Y",
      }),
    }));
    expect(status).toEqual({
      state: "paid",
      railId: "ULH030GXCK",
      amount: money(1000n, "KES"),
      accountName: "John Doe",
    });
  });

  it.each([
    [1, "insufficient_float"],
    [2, "amount_not_allowed"],
    [3, "amount_not_allowed"],
    [2001, "not_permitted"],
    [2020, "amount_not_allowed"],
    ["SFC_IC0003", "account_not_found"],
  ])("result %s means %s", async (ResultCode, code) => {
    const status = await tell("result", (reference) => ({
      ResultCode,
      OriginatorConversationID: reference,
      TransactionID: "ULH030GXCN",
    }));
    expect(status).toEqual({ state: "failed", code });
  });

  it("a result about another payment than its address is refused", async () => {
    const about = (OriginatorConversationID: string) => () => ({
      ResultCode: 1,
      OriginatorConversationID,
    });
    await expect(tell("result", about(randomUUID()))).rejects.toThrow(CallbackRefused);
  });
});

describe("its answer to a question", () => {
  // The id on top is the question's own.
  const QUESTION = "8f38-49f8-9be4-b87d691148b43960454";
  const found = (reference: string, more: object) => ({
    ResultCode: 0,
    OriginatorConversationID: QUESTION,
    TransactionID: "ULH1000000",
    ...values({
      DebitPartyName: "600992 - Safaricom Daraja 992",
      CreditPartyName: "254708374149 - John Doe",
      OriginatorConversationID: reference,
      TransactionReason: undefined,
      ReasonType: "Business Payment to Customer via API",
      Amount: 10,
      ConversationID: "AG_20261217_010010030riuzv9cpkud",
      ReceiptNo: "ULH030GXCK",
      ...more,
    }),
  });

  it("paid", async () => {
    const status = await tell("status", (reference) =>
      found(reference, {
        DebitPartyCharges: "Fee For B2C Payment|KES|33.60",
        TransactionStatus: "Completed",
      }),
    );
    expect(status).toMatchObject({ state: "paid", railId: "ULH030GXCK", accountName: "John Doe" });
  });

  it("not paid, for which it still has a receipt number", async () => {
    const status = await tell("status", (reference) =>
      found(reference, { TransactionStatus: "Cancelled" }),
    );
    expect(status).toEqual({ state: "failed", code: "cancelled" });
  });

  it("never heard of it", async () => {
    const status = await tell("status", () => ({
      ResultCode: 2033,
      ResultDesc: "The transaction receipt number cannot be found by the specified id.",
      OriginatorConversationID: QUESTION,
      TransactionID: "ULH1000000",
    }));
    expect(status).toEqual({ state: "failed", code: "not_received" });
  });

  it.each([1, 21, 2001, 2032])(
    "code %i is about the question, and says nothing about the payment",
    async (ResultCode) => {
      const said = tell("status", () => ({ ResultCode, OriginatorConversationID: QUESTION }));
      await expect(said).rejects.toThrow(RailUnclear);
    },
  );

  it("about another payment is refused", async () => {
    const said = tell("status", () => found(randomUUID(), { TransactionStatus: "Completed" }));
    await expect(said).rejects.toThrow(CallbackRefused);
  });
});
