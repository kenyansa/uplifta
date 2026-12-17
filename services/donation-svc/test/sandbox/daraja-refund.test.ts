// An M-Pesa payment taken back in Safaricom's real sandbox. Its test number
// never answers a prompt, so this uses the sandbox's own simulated payment, to a
// number that has one: not the one donations go to.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";
import { uuidV7 } from "@uplifta/contracts";
import { money } from "@uplifta/money";
import { DARAJA_TEST_SHORTCODE, darajaSecurityCredential } from "@uplifta/rails";
import { startPublicCallbacks, type PublicCallbacks } from "@uplifta/test-utils";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SANDBOX, TEST_PHONE, daraja } from "../../src/daraja.ts";

const env = parseEnv(readFileSync(new URL("../../../../.env", import.meta.url), "utf8"));
const initiator = {
  name: env["DARAJA_INITIATOR_NAME"] ?? "",
  password: env["DARAJA_INITIATOR_PASSWORD"] ?? "",
};
const keys = `${env["DARAJA_CONSUMER_KEY"] ?? ""}:${env["DARAJA_CONSUMER_SECRET"] ?? ""}`;

let callbacks: PublicCallbacks;
beforeAll(async () => {
  callbacks = await startPublicCallbacks();
});
afterAll(() => callbacks.stop());

/** What only this test needs of Daraja. */
async function call(path: string, body?: object): Promise<Record<string, string>> {
  const authorization =
    body === undefined
      ? `Basic ${Buffer.from(keys).toString("base64")}`
      : `Bearer ${(await call("/oauth/v1/generate?grant_type=client_credentials"))["access_token"] ?? ""}`;
  const response = await fetch(SANDBOX + path, {
    ...(body && { method: "POST", body: JSON.stringify(body) }),
    headers: { authorization, "content-type": "application/json" },
  });
  return (await response.json()) as Record<string, string>;
}

async function paidReceipt(shillings: string): Promise<string> {
  const { OriginatorCoversationID } = await call("/mpesa/c2b/v1/simulate", {
    ShortCode: DARAJA_TEST_SHORTCODE,
    CommandID: "CustomerPayBillOnline",
    Amount: shillings,
    Msisdn: TEST_PHONE,
    BillRefNumber: "UPLTEST",
  });
  await sleep(10_000);
  const address = `${callbacks.url}/receipt/${randomUUID()}`;
  await call("/mpesa/transactionstatus/v1/query", {
    Initiator: initiator.name,
    SecurityCredential: darajaSecurityCredential(initiator.password),
    CommandID: "TransactionStatusQuery",
    OriginalConversationID: OriginatorCoversationID,
    PartyA: DARAJA_TEST_SHORTCODE,
    IdentifierType: "4",
    ResultURL: address,
    QueueTimeOutURL: address,
    Remarks: "Status",
  });
  const { body } = await callbacks.next(({ path }) => address.endsWith(path));
  expect(body).toContain('"Completed"');
  return /"ReceiptNo","Value":"(\w+)"/.exec(body.replace(/\s/g, ""))?.[1] ?? "";
}

it("goes back whole, and only once however often we ask", async () => {
  const gateway = daraja({
    consumerKey: env["DARAJA_CONSUMER_KEY"] ?? "",
    consumerSecret: env["DARAJA_CONSUMER_SECRET"] ?? "",
    shortcode: DARAJA_TEST_SHORTCODE,
    passkey: "unused",
    callbackBaseUrl: callbacks.url,
    initiator,
  });
  const amount = money(2000n, "KES");
  const refund = {
    refundId: uuidV7(),
    paymentReference: "",
    receipt: await paidReceipt("20"),
    amount,
  };
  const ask = async () => {
    const from = callbacks.received.length;
    await gateway.refund(refund);
    const { path, body } = await callbacks.next((one) => one.path.includes(refund.refundId), from);
    const [id = "", secret = ""] = path.split("/").slice(-2);
    return gateway.parseWebhook({ headers: {}, params: { id, secret }, body: Buffer.from(body) });
  };
  expect(await ask()).toMatchObject({
    about: "refund",
    code: "0",
    refund: { refundId: refund.refundId, state: "completed", amount },
  });
  expect(await ask()).toMatchObject({ code: "R000001", refund: { state: "completed" } });
});
