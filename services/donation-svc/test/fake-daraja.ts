// Daraja's M-Pesa Express as the sandbox was seen to behave on 2026-12-16
// (docs/sandboxes.md), with faults on demand. `npm run test:daraja` checks the
// real one, which never pays; the success here follows Safaricom's documents.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Fault } from "./fake-paypal.ts";

interface Push {
  merchant: string;
  checkout: string;
  callbackUrl: string;
  amount: string;
  reference: string;
  /** 4999 while the donor has the prompt on their phone. */
  code: string;
}

export async function startFakeDaraja() {
  const pushes: Push[] = [];
  const reversals: Record<string, string>[] = [];
  const faults: Fault[] = [];
  const bodies: Record<string, string>[] = [];
  let tokens = 0;
  /** Token N is refused once this reaches N. */
  let expired = 0;
  /** Runs after the prompt is sent and before the caller hears of it. */
  const meanwhile: ((push: Push) => Promise<unknown>)[] = [];
  let next: { status: number; body: object } | undefined;

  const refuse = (status: number, errorCode: string, errorMessage: string) => ({
    status,
    body: { requestId: "1", errorCode, errorMessage },
  });

  function handle(path: string, token: number, body: Record<string, string>) {
    if (path.startsWith("/oauth/")) {
      tokens++;
      return { status: 200, body: { access_token: String(tokens), expires_in: "3599" } };
    }
    if (token <= expired) return refuse(404, "404.001.03", "Invalid Access Token");
    if (next !== undefined) {
      const answer = next;
      next = undefined;
      return answer;
    }
    bodies.push(body);
    if (path === "/mpesa/stkpush/v1/processrequest") {
      const push: Push = {
        merchant: `${randomBytes(2).toString("hex")}-470b-8df7-${randomBytes(6).toString("hex")}`,
        // As the real one: the end of it is the donor's phone number.
        checkout: `ws_CO_${String(Date.now())}${String(pushes.length).padStart(4, "0")}${(body["PhoneNumber"] ?? "").slice(-9)}`,
        callbackUrl: body["CallBackURL"] ?? "",
        amount: body["Amount"] ?? "",
        reference: body["AccountReference"] ?? "",
        code: "4999",
      };
      pushes.push(push);
      return {
        status: 200,
        body: {
          MerchantRequestID: push.merchant,
          CheckoutRequestID: push.checkout,
          ResponseCode: "0",
          ResponseDescription: "Success. Request accepted for processing",
        },
      };
    }
    if (path === "/mpesa/reversal/v1/request") {
      reversals.push(body);
      return {
        status: 200,
        body: {
          OriginatorConversationID: "1cd1-46f5-af0b-8e330f1a2ac51701831",
          ConversationID: "AG_20261217_010010030rnmq66c81bi",
          ResponseCode: "0",
          ResponseDescription: "Accept the service request successfully.",
        },
      };
    }
    const push = pushes.find((p) => p.checkout === body["CheckoutRequestID"]);
    if (push === undefined) {
      return refuse(500, "500.001.1001", "The transaction does not Exist");
    }
    return {
      status: 200,
      body: {
        ResponseCode: "0",
        MerchantRequestID: push.merchant,
        CheckoutRequestID: push.checkout,
        ResultCode: push.code,
        ResultDesc: "",
      },
    };
  }

  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const path = request.url ?? "";
      const fault = faults.find((f) => f.times > 0 && f.match.test(path));
      if (fault !== undefined) fault.times--;
      const token = Number(request.headers.authorization?.replace("Bearer ", ""));
      const body = raw === "" ? {} : (JSON.parse(raw) as Record<string, string>);
      const answer =
        fault?.when === "before" ? { status: 500, body: {} } : handle(path, token, body);
      const [last] = pushes.slice(-1);
      if (path.includes("stkpush/") && last !== undefined) await meanwhile.shift()?.(last);
      if (fault?.how === "hang") return;
      response.writeHead(fault === undefined ? answer.status : 500, {
        "content-type": "application/json",
      });
      response.end(JSON.stringify(fault === undefined ? answer.body : {}));
    })();
  }).listen(0, "127.0.0.1");
  await once(server, "listening");

  /** The prompt of one gift: its callback address names it. */
  const find = (donationId: string) => {
    const push = pushes.find((p) => p.callbackUrl.includes(donationId));
    if (push === undefined) throw new Error("Daraja sent no prompt for this gift");
    return push;
  };
  return {
    baseUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    pushes,
    /** Every request to take a payment back. */
    reversals,
    faults,
    bodies,
    meanwhile,
    find,
    /** The next call gets this answer, and nothing is done. */
    answerNext(status: number, body: object) {
      next = { status, body };
    },
    expireTokens() {
      expired = tokens;
    },
    /** The donor answers the prompt. 0: they pay. */
    donorAnswers(donationId: string, code: number) {
      find(donationId).code = String(code);
    },
    callback(donationId: string, change: { Amount?: unknown; receipt?: string } = {}) {
      const push = find(donationId);
      const paid = push.code === "0";
      const { receipt = `U${randomBytes(5).toString("hex").slice(0, 9).toUpperCase()}`, Amount } =
        change;
      return {
        // The gateway takes /api off.
        url: new URL(push.callbackUrl).pathname.replace("/api", ""),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          Body: {
            stkCallback: {
              MerchantRequestID: push.merchant,
              CheckoutRequestID: push.checkout,
              ResultCode: Number(push.code),
              ResultDesc: "",
              ...(paid
                ? {
                    CallbackMetadata: {
                      Item: [
                        { Name: "Amount", Value: Amount ?? Number(push.amount) },
                        { Name: "MpesaReceiptNumber", Value: receipt },
                        { Name: "Balance" },
                        { Name: "TransactionDate", Value: 20261216084500 },
                        { Name: "PhoneNumber", Value: 254708374149 },
                      ],
                    },
                  }
                : {}),
            },
          },
        }),
      };
    },
    /** What the sandbox sent on 2026-12-17 after a reversal, with code 0 or another. */
    reversed(code: number | string = 0, amount: unknown = 1500) {
      const [last] = reversals.slice(-1);
      if (last === undefined) throw new Error("nobody asked Daraja for a reversal");
      return {
        url: new URL(last["ResultURL"] ?? "").pathname.replace("/api", ""),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          Result: {
            ResultType: 0,
            ResultCode: code,
            ResultDesc: "",
            OriginatorConversationID: "1cd1-46f5-af0b-8e330f1a2ac51701831",
            ConversationID: "AG_20261217_010010030rnmq66c81bi",
            TransactionID: code === 0 ? `R${last["TransactionID"] ?? ""}` : "ULH1000000",
            ...(code === 0
              ? {
                  ResultParameters: {
                    ResultParameter: [
                      { Key: "Amount", Value: amount },
                      { Key: "TransCompletedTime", Value: 20261217125405 },
                      { Key: "OriginalTransactionID", Value: last["TransactionID"] },
                      { Key: "Charge", Value: 0 },
                      { Key: "CreditPartyPublicName", Value: "254708374149 - John Doe" },
                    ],
                  },
                }
              : {}),
          },
        }),
      };
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
export type FakeDaraja = Awaited<ReturnType<typeof startFakeDaraja>>;
