import { generateKeyPairSync } from "node:crypto";
import { RAILS } from "@uplifta/contracts";
import { expect, it } from "vitest";
import { railsFrom } from "../src/rails.ts";

const env = { RAIL_SIMULATOR_SECRET: "a secret for tests that is long enough" };
const daraja = {
  ...env,
  PAYOUT_SANDBOXES: "mpesa-ke",
  DARAJA_CONSUMER_KEY: "key",
  DARAJA_CONSUMER_SECRET: "secret",
  DARAJA_INITIATOR_NAME: "testapi",
  DARAJA_INITIATOR_PASSWORD: "password",
  PUBLIC_CALLBACK_BASE_URL: "https://uplifta.example",
};
/** Its sandbox is asked more gently than the simulator. */
const pace = (rails: ReturnType<typeof railsFrom>) => rails.get("mpesa-ke")?.limits().perSecond;

it("every rail is simulated, unless told otherwise", () => {
  const rails = railsFrom({ ...daraja, PAYOUT_SANDBOXES: "" });
  expect([...rails.keys()].sort()).toEqual(Object.keys(RAILS).sort());
  expect(pace(rails)).toBe(50);
});

it("connects the rails it names, and no other", () => {
  const rails = railsFrom(daraja);
  expect(rails.size).toBe(Object.keys(RAILS).length);
  expect([pace(rails), rails.get("airtel-ke")?.limits().perSecond]).toEqual([2, 50]);
});

it("connects MTN without a public address, as its own account", () => {
  const mtn = {
    ...env,
    PAYOUT_SANDBOXES: "mtn-ug",
    MTN_MOMO_DISBURSEMENT_SUBSCRIPTION_KEY: "key",
    MTN_MOMO_API_USER: "user",
    MTN_MOMO_API_KEY: "secret",
  };
  const rails = railsFrom(mtn);
  expect(rails.get("mtn-ug")?.account).toMatch(/^mtn-sandbox/);
  // Asked soon, since nobody calls back.
  expect(rails.get("mtn-ug")?.limits().callbackWithinS).toBeNull();
  expect(rails.get("mpesa-ke")?.account).toBe("simulator");
  expect(railsFrom(daraja).get("mpesa-ke")?.account).toBe("daraja-sandbox/600992");
  expect(() => railsFrom({ ...mtn, MTN_MOMO_API_USER: "" })).toThrow("Missing MTN_MOMO_API_USER");
});

it("connects Vodacom without a public address, and Airtel not yet", () => {
  const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const vodacom = {
    ...env,
    PAYOUT_SANDBOXES: "mpesa-tz",
    VODACOM_MPESA_API_KEY: "key",
    VODACOM_MPESA_PUBLIC_KEY: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const rails = railsFrom(vodacom);
  expect(rails.get("mpesa-tz")?.account).toMatch(/^vodacom-sandbox\//);
  expect(rails.get("mpesa-tz")?.limits().callbackWithinS).toBeNull();
  expect(() => railsFrom({ ...vodacom, VODACOM_MPESA_PUBLIC_KEY: "" })).toThrow(
    "Missing VODACOM_MPESA_PUBLIC_KEY",
  );
  // It waits for its keys (PLAN 4.2); until then the simulator pays.
  expect(() => railsFrom({ ...env, PAYOUT_SANDBOXES: "airtel-ke" })).toThrow(
    "airtel-ke has no sandbox",
  );
});

it("says what is missing or wrong before anything starts", () => {
  expect(() => railsFrom({ ...daraja, PUBLIC_CALLBACK_BASE_URL: "" })).toThrow(
    "Missing PUBLIC_CALLBACK_BASE_URL",
  );
  expect(() => railsFrom({ ...daraja, DARAJA_INITIATOR_PASSWORD: " " })).toThrow(
    "Missing DARAJA_INITIATOR_PASSWORD",
  );
  expect(() => railsFrom({ ...daraja, PAYOUT_SANDBOXES: "mpesa-ke,bank-ke" })).toThrow(
    "bank-ke has no sandbox",
  );
  expect(() => railsFrom({})).toThrow("Missing RAIL_SIMULATOR_SECRET");
});
