// What Vodacom's sandbox said on 2026-12-21, word for word, and what we sent it.
// `npm run test:vodacom-payouts` asks the real one.
import { constants, generateKeyPairSync, privateDecrypt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { money } from "@uplifta/money";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { VODACOM_TEST_NUMBER, VODACOM_TEST_SHORTCODE, vodacomSandbox } from "../src/index.ts";
import { RailUnclear, type PayoutRail } from "../src/types.ts";

interface Sent {
  method: string;
  path: string;
  query: URLSearchParams;
  /** The bearer as Vodacom reads it, once decrypted with its private key. */
  bearer: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}
interface Reply {
  status: number;
  body?: object;
}

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const options = {
  apiKey: "an api key",
  publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
};
const SESSION = "a session key";
const decrypt = (bearer: string) =>
  privateDecrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(bearer, "base64"),
  ).toString();

let server: Server;
let rail: PayoutRail;
let sent: Sent[] = [];
let signIns: string[] = [];
let answer: (sent: Sent) => Reply;

const said = (code: string, desc: string, more: object = {}) => ({
  output_ResponseCode: code,
  output_ResponseDesc: desc,
  output_ConversationID: "cd111e1632b8469f957f69200bb3996e",
  ...more,
});
const PAID = (sent: Sent): Reply => ({
  status: 201,
  body: said("INS-0", "Request processed successfully", {
    output_TransactionID: "FCJljxFwYvql",
    output_ThirdPartyConversationID: sent.body["input_ThirdPartyConversationID"],
  }),
});

beforeAll(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url ?? "", "http://x");
      const bearer = decrypt((request.headers.authorization ?? "").replace(/^Bearer /, ""));
      let reply: Reply;
      if (url.pathname.endsWith("/getSession/")) {
        signIns.push(bearer);
        reply = {
          status: 200,
          body: { ...said("INS-0", "Request processed successfully"), output_SessionID: SESSION },
        };
      } else {
        const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as Sent["body"];
        const one = {
          method: request.method ?? "",
          path: url.pathname,
          query: url.searchParams,
          bearer,
          headers: request.headers,
          body,
        };
        sent.push(one);
        reply = answer(one);
      }
      response.writeHead(reply.status).end(reply.body && JSON.stringify(reply.body));
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
});
afterAll(() => server.close());
beforeEach(() => {
  const { port } = server.address() as AddressInfo;
  rail = vodacomSandbox({ ...options, baseUrl: `http://127.0.0.1:${String(port)}` });
  sent = [];
  signIns = [];
  answer = PAID;
});

const order = (phone = "+255712345678") => ({
  reference: randomUUID(),
  amount: money(2_500_000n, "TZS"),
  to: { phone },
});
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);

describe("what we send", () => {
  it("to its test number, our reference without dashes, both keys encrypted", async () => {
    const mine = order();
    expect(await rail.submit(mine)).toEqual({ state: "paid", railId: "FCJljxFwYvql" });
    expect(signIns).toEqual([options.apiKey]);
    const [{ method, path, bearer, headers, body } = {} as Sent] = sent;
    expect([method, path]).toEqual(["POST", "/ipg/v2/vodacomTZN/b2cPayment/"]);
    expect(bearer).toBe(SESSION);
    expect(headers.origin).toBe("*");
    const ours = mine.reference.replaceAll("-", "");
    expect(body).toEqual({
      input_Amount: "25000",
      input_Country: "TZN",
      input_Currency: "TZS",
      input_CustomerMSISDN: VODACOM_TEST_NUMBER,
      input_ServiceProviderCode: VODACOM_TEST_SHORTCODE,
      input_ThirdPartyConversationID: ours,
      input_TransactionReference: ours.slice(0, 20),
      input_PaymentItemsDesc: "Cash transfer",
    });
    expect(JSON.stringify(sent)).not.toContain("712345678");
  });

  it("signs in once for many calls", async () => {
    await rail.submit(order());
    await rail.submit(order());
    expect(signIns).toHaveLength(1);
  });

  it("only goes to Vodacom's sandbox, and refuses a key that is not one", () => {
    const at = (baseUrl: string) => () => vodacomSandbox({ ...options, baseUrl });
    expect(at("https://openapi.m-pesa.com/openapi")).toThrow("sandboxes");
    expect(at("http://openapi.m-pesa.com/sandbox")).toThrow("sandboxes");
    expect(() => vodacomSandbox({ ...options, publicKey: "not a key" })).toThrow("public key");
    expect(vodacomSandbox(options).limits().callbackWithinS).toBeNull();
  });

  it("is another account with another key, and does not show which", () => {
    const { account } = vodacomSandbox(options);
    expect(account).toMatch(/^vodacom-sandbox\/[0-9a-f]{12}$/);
    expect(vodacomSandbox({ ...options, apiKey: "another" }).account).not.toBe(account);
  });
});

describe("its answer to a payment", () => {
  it("sent before: how that one went is what counts", async () => {
    answer = () => ({ status: 409, body: said("INS-10", "Duplicate Transaction") });
    expect(await rail.submit(order())).toEqual({ state: "pending" });
  });

  it("a session key it does not know: not sent, and we sign in again", async () => {
    answer = () => ({ status: 400, body: { output_error: "Bad Session Key" } });
    expect(await rail.submit(order())).toEqual({ state: "not_sent" });
    answer = PAID;
    expect(await rail.submit(order())).toMatchObject({ state: "paid" });
    expect(signIns).toHaveLength(2);
  });

  it.each([
    ["INS-2051", "MSISDN invalid.", "account_not_found"],
    ["INS-13", "Invalid Shortcode Used", "not_permitted"],
    [
      "INS-17",
      "Invalid Transaction Reference. Length Should Be Between 1 and 20.",
      "not_permitted",
    ],
    ["INS-28", "Invalid ThirdPartyConversationID Used", "not_permitted"],
  ])("%s, %s: failed, %s", async (code, desc, why) => {
    answer = () => ({ status: 400, body: said(code, desc) });
    expect(await rail.submit(order())).toEqual({ state: "failed", code: why });
  });

  it("INS-999, Invalid Use Case, says nothing of the money: unclear", async () => {
    answer = () => ({ status: 400, body: said("INS-999", "Invalid Use Case") });
    await expect(rail.submit(order())).rejects.toThrow(RailUnclear);
  });
});

describe("its answer to a question", () => {
  const ask = (reply: (question: string) => Reply) => {
    answer = (one) => reply(one.query.get("input_ThirdPartyConversationID") ?? "");
    return rail.queryStatus({ reference: randomUUID(), sentAt: ago(10) });
  };

  it("asks by our reference, with an id of its own for the question", async () => {
    const reference = randomUUID();
    answer = () => ({ status: 400, body: said("INS-999", "Invalid Use Case") });
    await expect(rail.queryStatus({ reference, sentAt: ago(10) })).rejects.toThrow(RailUnclear);
    const [{ path, query } = {} as Sent] = sent;
    expect(path).toBe("/ipg/v2/vodacomTZN/queryTransactionStatus/");
    expect(query.get("input_QueryReference")).toBe(reference.replaceAll("-", ""));
    expect(query.get("input_ThirdPartyConversationID")).toMatch(/^[0-9a-f]{32}$/);
    expect(query.get("input_ThirdPartyConversationID")).not.toBe(reference.replaceAll("-", ""));
  });

  it("the sandbox answers every question INS-999: never knowing, so a person decides", async () => {
    await expect(
      ask(() => ({ status: 400, body: said("INS-999", "Invalid Use Case") })),
    ).rejects.toThrow(RailUnclear);
  });

  it("completed, about our question: paid", async () => {
    expect(
      await ask((question) => ({
        status: 200,
        body: said("INS-0", "Request processed successfully", {
          output_ThirdPartyConversationID: question,
          output_ResponseTransactionStatus: "Completed",
          output_TransactionID: "FCJljxFwYvql",
        }),
      })),
    ).toEqual({ state: "paid", railId: "FCJljxFwYvql" });
  });

  it("an answer to another question is unclear", async () => {
    await expect(
      ask(() => ({
        status: 200,
        body: said("INS-0", "Request processed successfully", {
          output_ThirdPartyConversationID: "a5b08a95ebda4e2a9bc9e6a09bb5946c",
          output_ResponseTransactionStatus: "Completed",
          output_TransactionID: "FCJljxFwYvql",
        }),
      })),
    ).rejects.toThrow(RailUnclear);
  });
});

it("its statement gives our reference back as we write it", () => {
  const reference = randomUUID();
  const csv = [
    "Receipt No.,Completion Time,Details,Withdrawn,Third Party Conversation ID",
    `FCJljxFwYvql,2026-12-21 10:00:00,Cash transfer,25000,${reference.replaceAll("-", "")}`,
  ].join("\n");
  expect(rail.parseStatement(csv)).toEqual([
    {
      railId: "FCJljxFwYvql",
      reference,
      amount: money(2_500_000n, "TZS"),
      at: new Date("2026-12-21T07:00:00Z"),
    },
  ]);
});
