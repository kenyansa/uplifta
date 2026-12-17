// M-Pesa payouts through Safaricom's real sandbox, to its test number.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { money } from "@uplifta/money";
import { startPublicCallbacks, type PublicCallbacks } from "@uplifta/test-utils";
import { afterAll, beforeAll, expect, it } from "vitest";
import { DARAJA_TEST_PHONE, darajaSandbox, type PayoutRail } from "../../src/index.ts";

const env = parseEnv(readFileSync(new URL("../../../../.env", import.meta.url), "utf8"));

let callbacks: PublicCallbacks;
let rail: PayoutRail;
beforeAll(async () => {
  callbacks = await startPublicCallbacks();
  rail = darajaSandbox({
    consumerKey: env["DARAJA_CONSUMER_KEY"] ?? "",
    consumerSecret: env["DARAJA_CONSUMER_SECRET"] ?? "",
    initiatorName: env["DARAJA_INITIATOR_NAME"] ?? "",
    initiatorPassword: env["DARAJA_INITIATOR_PASSWORD"] ?? "",
    callbackBaseUrl: callbacks.url,
  });
});
afterAll(() => callbacks.stop());

const order = (shillings: bigint) => ({
  reference: randomUUID(),
  amount: money(shillings * 100n, "KES"),
  to: { phone: `+${DARAJA_TEST_PHONE}` },
});
async function hear(kind: "result" | "status", reference: string, from = 0) {
  const { path, body } = await callbacks.next(
    (callback) => callback.path.startsWith(`/mpesa-ke/${kind}/${reference}/`),
    from,
  );
  const secret = path.split("/").at(-1) ?? "";
  return rail.parseCallback({ params: { kind, reference, secret }, body }).status;
}
async function ask(reference: string) {
  const from = callbacks.received.length;
  const sentAt = new Date(Date.now() - 600_000);
  expect(await rail.queryStatus({ reference, sentAt })).toEqual({ state: "asked" });
  return hear("status", reference, from);
}

it("pays once, however often it is sent, and says the same when asked", async () => {
  const mine = order(1500n);
  expect(await rail.submit(mine)).toEqual({ state: "pending" });
  const paid = await hear("result", mine.reference);
  expect(paid).toMatchObject({ state: "paid", amount: mine.amount, accountName: "John Doe" });

  expect(await rail.submit(mine)).toEqual({ state: "pending" });
  expect(await ask(mine.reference)).toEqual(paid);
});

it("says that it never heard of a payment", async () => {
  expect(await ask(randomUUID())).toEqual({ state: "failed", code: "not_received" });
});
