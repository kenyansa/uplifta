// What MTN's sandbox said on 2026-12-17, word for word, and what we sent it.
// `npm run test:mtn-payouts` asks the real one.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { money } from "@uplifta/money";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MTN_TEST_PHONE, mtnSandbox, mtnTestPhone } from "../src/index.ts";
import { RailUnclear, type PayoutRail } from "../src/types.ts";

interface Sent {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}
interface Reply {
  status: number;
  body?: object;
}
let server: Server;
let rail: PayoutRail;
let sent: Sent[] = [];
let answer: (path: string) => Reply;
let signIns = 0;
const ACCEPTED: Reply = { status: 202 };
const NOT_FOUND: Reply = {
  status: 404,
  body: { message: "Requested resource was not found.", code: "RESOURCE_NOT_FOUND" },
};
const options = { subscriptionKey: "subscription", apiUser: "user", apiKey: "a secret key" };

beforeAll(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const { url: path = "", method = "", headers } = request;
      const signingIn = path === "/disbursement/token/";
      if (signingIn) signIns++;
      else {
        const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as Sent["body"];
        sent.push({ path, method, headers, body });
      }
      const { status, body } = signingIn
        ? { status: 200, body: { access_token: "t", token_type: "access_token", expires_in: 3600 } }
        : answer(path);
      // It takes a payment with an empty body.
      response.writeHead(status).end(body && JSON.stringify(body));
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
});
afterAll(() => server.close());
beforeEach(() => {
  const { port } = server.address() as AddressInfo;
  rail = mtnSandbox({ ...options, baseUrl: `http://127.0.0.1:${String(port)}` });
  sent = [];
  signIns = 0;
  answer = () => ACCEPTED;
});

const order = (phone = "+256712345678") => ({
  reference: randomUUID(),
  amount: money(150_000n, "UGX"),
  to: { phone },
});
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const found = (reference: string, more: object): Reply => ({
  status: 200,
  body: {
    amount: "150000",
    currency: "EUR",
    externalId: reference,
    payee: { partyIdType: "MSISDN", partyId: MTN_TEST_PHONE },
    payerMessage: "Cash transfer",
    payeeNote: "Cash transfer",
    ...more,
  },
});
const ask = (more: object, about?: string) => {
  const reference = randomUUID();
  answer = () => found(about ?? reference, more);
  return rail.queryStatus({ reference, sentAt: ago(10) });
};

describe("what we send", () => {
  it("as many euros as it is shillings, to nobody's number, with our reference", async () => {
    const mine = order();
    expect(await rail.submit(mine)).toEqual({ state: "pending" });
    expect(sent).toHaveLength(1);
    const [{ method, path, headers, body } = { headers: {} } as Sent] = sent;
    expect([method, path]).toEqual(["POST", "/disbursement/v1_0/transfer"]);
    expect(headers).toMatchObject({
      "x-reference-id": mine.reference,
      "x-target-environment": "sandbox",
      "ocp-apim-subscription-key": "subscription",
      authorization: "Bearer t",
    });
    // Its user knows no host of ours, and it would refuse the payment.
    expect(headers).not.toHaveProperty("x-callback-url");
    expect(body).toMatchObject({
      amount: "150000",
      currency: "EUR",
      externalId: mine.reference,
      payee: { partyIdType: "MSISDN", partyId: MTN_TEST_PHONE },
    });
    expect(JSON.stringify(sent)).not.toContain("712345678");
  });

  it("only fourteen numbers of ours stand for MTN's test numbers", () => {
    const all = Array.from({ length: 1000 }, (_, n) => String(n).padStart(3, "0"));
    const special = all.filter((n) => mtnTestPhone(`+256770123${n}`) !== MTN_TEST_PHONE);
    expect([special.length, special[0], special.at(-1)]).toEqual([14, "450", "463"]);
    expect(mtnTestPhone("+256770123457")).toBe("46733123457");
    expect(mtnTestPhone("+256712123457")).toBe(MTN_TEST_PHONE);
    expect(mtnTestPhone("+2567701234570")).toBe(MTN_TEST_PHONE);
  });

  it("signs in once for many calls", async () => {
    await rail.submit(order());
    await rail.submit(order());
    await ask({ status: "PENDING" });
    expect(signIns).toBe(1);
  });

  it("only goes to MTN's sandbox", () => {
    const at = (baseUrl: string) => () => mtnSandbox({ ...options, baseUrl });
    expect(at("https://proxy.momoapi.mtn.com")).toThrow("sandboxes");
    expect(at("http://sandbox.momodeveloper.mtn.com")).toThrow("sandboxes");
    expect(mtnSandbox(options).limits().callbackWithinS).toBeNull();
  });

  it("is another account with another user, and does not show which", () => {
    const { account } = mtnSandbox(options);
    expect(account).toMatch(/^mtn-sandbox\/[0-9a-f]{12}$/);
    expect(mtnSandbox({ ...options, apiUser: "another" }).account).not.toBe(account);
    expect(mtnSandbox({ ...options, apiKey: "a newer key" }).account).toBe(account);
  });
});

describe("its answer to a payment", () => {
  it("sent before: how that one went is what counts", async () => {
    answer = () => ({
      status: 409,
      body: {
        message: "Duplicated reference id. Creation of resource failed.",
        code: "RESOURCE_ALREADY_EXIST",
      },
    });
    expect(await rail.submit(order())).toEqual({ state: "pending" });
  });

  it("refused, without a word why", async () => {
    answer = () => ({ status: 400 });
    expect(await rail.submit(order())).toEqual({ state: "failed", code: "refused" });
  });

  it("an old token: not sent, and we sign in again", async () => {
    answer = () => ({ status: 401 });
    expect(await rail.submit(order())).toEqual({ state: "not_sent" });
    answer = () => ACCEPTED;
    expect(await rail.submit(order())).toEqual({ state: "pending" });
    expect(signIns).toBe(2);
  });

  it.each(["INVALID_CURRENCY", "INVALID_CALLBACK_URL_HOST", "NOT_ALLOWED_TARGET_ENVIRONMENT"])(
    "HTTP 500 with %s is unclear, like any other 500",
    async (code) => {
      answer = () => ({ status: 500, body: { message: "…", code } });
      await expect(rail.submit(order())).rejects.toThrow(RailUnclear);
    },
  );
});

describe("its answer to a question", () => {
  it("paid: the amount is in shillings again", async () => {
    expect(await ask({ financialTransactionId: "1166413130", status: "SUCCESSFUL" })).toEqual({
      state: "paid",
      railId: "1166413130",
      amount: money(150_000n, "UGX"),
    });
  });

  it("still under way", async () => {
    expect(await ask({ status: "PENDING" })).toEqual({ state: "pending" });
  });

  it.each([
    ["INTERNAL_PROCESSING_ERROR", "refused"],
    ["APPROVAL_REJECTED", "cancelled"],
    ["EXPIRED", "expired"],
    ["NOT_ENOUGH_FUNDS", "insufficient_float"],
    ["PAYER_LIMIT_REACHED", "limit_reached"],
    ["PAYEE_NOT_FOUND", "account_not_found"],
    ["NOT_ALLOWED", "not_permitted"],
    ["NOT_ALLOWED_TARGET_ENVIRONMENT", "not_permitted"],
    ["INVALID_CALLBACK_URL_HOST", "not_permitted"],
    ["INVALID_CURRENCY", "not_permitted"],
    ["SERVICE_UNAVAILABLE", "refused"],
  ])("failed with %s means %s", async (reason, code) => {
    expect(await ask({ status: "FAILED", reason })).toEqual({ state: "failed", code });
  });

  it("paid in another currency, or another payment, is unclear", async () => {
    const paid = { financialTransactionId: "1", status: "SUCCESSFUL" };
    await expect(ask({ ...paid, currency: "UGX" })).rejects.toThrow(RailUnclear);
    await expect(ask(paid, randomUUID())).rejects.toThrow(RailUnclear);
  });

  it("never heard of it: certain only after a while", async () => {
    answer = () => NOT_FOUND;
    const reference = randomUUID();
    expect(await rail.queryStatus({ reference, sentAt: new Date() })).toEqual({ state: "pending" });
    expect(await rail.queryStatus({ reference, sentAt: ago(10) })).toEqual({
      state: "failed",
      code: "not_received",
    });
  });
});

describe("whose number it is", () => {
  const nameOf = async () => {
    if (rail.lookupAccountName === undefined) throw new Error("it has no lookup");
    return rail.lookupAccountName({ phone: "+256712345678" });
  };
  const says = (active: Reply, info: Reply) => {
    answer = (path) => (path.endsWith("/active") ? active : info);
  };
  const YES: Reply = { status: 200, body: { result: true } };

  it("the name, in parts", async () => {
    says(YES, { status: 200, body: { sub: "0", given_name: "Sand", family_name: "Box" } });
    expect(await nameOf()).toBe("Sand Box");
  });

  it("nobody's, or no longer in use", async () => {
    const broken = { status: 500, body: { code: "INTERNAL_PROCESSING_ERROR" } };
    says(NOT_FOUND, broken);
    expect(await nameOf()).toBeUndefined();
    says({ status: 200, body: { result: false } }, broken);
    expect(await nameOf()).toBeUndefined();
  });

  it("no answer is not a no", async () => {
    says(YES, { status: 500, body: { code: "INTERNAL_PROCESSING_ERROR" } });
    await expect(nameOf()).rejects.toThrow(RailUnclear);
    says({ status: 500 }, YES);
    await expect(nameOf()).rejects.toThrow(RailUnclear);
  });
});
