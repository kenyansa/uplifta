// What is true of MTN's sandbox only. docs/sandboxes.md says how we know.
import { createHash, createHmac } from "node:crypto";
import { callbackBook } from "./callbacks.ts";
import { MTN_SANDBOX, railHttp } from "./http.ts";
import { limitsOf } from "./limits.ts";
import { mtn } from "./mtn.ts";
import type { PayoutRail } from "./types.ts";

/** No Ugandan number looks like this, so it is nobody's. Payments to it succeed. */
export const MTN_TEST_PHONE = "256000000000";

/**
 * Whom the sandbox pays: never the number we were given, but one that nobody
 * has. +256 770 123 450 to 463 stand for MTN's own test numbers with the same
 * ending, 46733123450 to 463, each of which fails or waits in its own way.
 */
export function mtnTestPhone(phone: string): string {
  const ending = /^\+256770123(4(?:5\d|6[0-3]))$/.exec(phone)?.[1];
  return ending === undefined ? MTN_TEST_PHONE : `46733123${ending}`;
}

export interface MtnSandboxOptions {
  subscriptionKey: string;
  /**
   * From `npm run mtn:user`. MTN shows a payment only to the API user that made
   * it, so this must stay the same while a payment is under way.
   */
  apiUser: string;
  apiKey: string;
  /** A stand-in on this machine, for tests. */
  baseUrl?: string;
}

/** MTN Mobile Money in Uganda, through MTN's real sandbox. */
export function mtnSandbox(options: MtnSandboxOptions): PayoutRail {
  const { subscriptionKey, apiUser, apiKey, baseUrl = MTN_SANDBOX } = options;
  const secret = createHmac("sha256", apiKey).update("uplifta mtn payouts").digest("hex");
  return mtn({
    http: railHttp({ baseUrl, timeoutMs: 20_000 }),
    // It can call back only to the host its user was made with, and a tunnel has
    // a new one each time. It answers questions at once, so we ask instead.
    callbacks: callbackBook("mtn-ug", "https://callback.invalid", secret),
    limits: limitsOf("mtn-ug", { perSecond: 5, concurrent: 5, callbackWithinS: null }),
    apiUser,
    apiKey,
    subscriptionKey,
    targetEnvironment: "sandbox",
    sandbox: { currency: "EUR", payee: mtnTestPhone },
    account: `mtn-sandbox/${createHash("sha256").update(apiUser).digest("hex").slice(0, 12)}`,
  });
}
