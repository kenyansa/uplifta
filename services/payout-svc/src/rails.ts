// Which rails are real. Each is our own simulator, unless PAYOUT_SANDBOXES
// names it; then it is its provider's sandbox.
import type { Rail } from "@uplifta/contracts";
import {
  darajaSandbox,
  mtnSandbox,
  simulatedRails,
  vodacomSandbox,
  type PayoutRail,
} from "@uplifta/rails";

type Env = Readonly<Record<string, string | undefined>>;

interface Settings {
  /** Empty if it is not set. */
  get: (name: string) => string;
  /** Throws if it is not set. */
  need: (name: string) => string;
}

/** Airtel's waits for its keys (PLAN 4.2): until then its rails are the simulator. */
const SANDBOXES: Partial<Record<Rail, (settings: Settings) => PayoutRail>> = {
  "mpesa-ke": ({ get, need }) =>
    darajaSandbox({
      consumerKey: need("DARAJA_CONSUMER_KEY"),
      consumerSecret: need("DARAJA_CONSUMER_SECRET"),
      initiatorName: need("DARAJA_INITIATOR_NAME"),
      initiatorPassword: need("DARAJA_INITIATOR_PASSWORD"),
      shortcode: get("DARAJA_B2C_SHORTCODE") || undefined,
      // Without the tunnel nobody would ever tell us how a payment ended.
      callbackBaseUrl: `${need("PUBLIC_CALLBACK_BASE_URL")}/api/rail-callbacks`,
    }),
  "mtn-ug": ({ need }) =>
    mtnSandbox({
      subscriptionKey: need("MTN_MOMO_DISBURSEMENT_SUBSCRIPTION_KEY"),
      apiUser: need("MTN_MOMO_API_USER"),
      apiKey: need("MTN_MOMO_API_KEY"),
    }),
  "mpesa-tz": ({ need }) =>
    vodacomSandbox({
      apiKey: need("VODACOM_MPESA_API_KEY"),
      publicKey: need("VODACOM_MPESA_PUBLIC_KEY"),
    }),
};

export function railsFrom(env: Env): ReadonlyMap<Rail, PayoutRail> {
  const get = (name: string) => env[name]?.trim() ?? "";
  const secret = get("RAIL_SIMULATOR_SECRET");
  if (secret === "")
    throw new Error("Missing RAIL_SIMULATOR_SECRET (npm run infra:up fills in .env)");
  const rails = new Map(
    simulatedRails({
      baseUrl: get("RAIL_SIMULATOR_URL") || "http://127.0.0.1:4011",
      secret,
      callbackBaseUrl: get("RAIL_CALLBACK_BASE_URL") || "http://127.0.0.1:4004/rail-callbacks",
    }),
  );
  const wanted = get("PAYOUT_SANDBOXES")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  for (const name of wanted) {
    const connect = Object.entries(SANDBOXES).find(([rail]) => rail === name)?.[1];
    if (connect === undefined) {
      throw new Error(
        `PAYOUT_SANDBOXES: ${name} has no sandbox; only ${Object.keys(SANDBOXES).join(", ")}`,
      );
    }
    const need = (variable: string) => {
      const found = get(variable);
      if (found === "") {
        throw new Error(`Missing ${variable} for the ${name} sandbox (docs/sandboxes.md)`);
      }
      return found;
    };
    // A sandbox pays its own test numbers, so the names it knows are not our people's.
    const rail = connect({ get, need });
    delete rail.lookupAccountName;
    rails.set(rail.rail, rail);
  }
  return rails;
}
