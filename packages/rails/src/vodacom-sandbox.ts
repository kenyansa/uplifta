// What is true of Vodacom's M-Pesa Open API sandbox (Tanzania) only.
// docs/sandboxes.md says how we know.
import { constants, createHash, createPublicKey, publicEncrypt } from "node:crypto";
import { callbackBook } from "./callbacks.ts";
import { VODACOM_SANDBOX, railHttp } from "./http.ts";
import { limitsOf } from "./limits.ts";
import type { PayoutRail } from "./types.ts";
import { vodacom } from "./vodacom.ts";

/** The one number its sandbox pays; any other is INS-999. */
export const VODACOM_TEST_NUMBER = "000000000001";
/** Its sandbox's service provider code. */
export const VODACOM_TEST_SHORTCODE = "000000";

export interface VodacomSandboxOptions {
  apiKey: string;
  /** As the portal shows it: base64 of the key, on one line. */
  publicKey: string;
  serviceProviderCode?: string | undefined;
  /** A stand-in on this machine, for tests. */
  baseUrl?: string;
}

/** M-Pesa in Tanzania, through Vodacom's real sandbox. */
export function vodacomSandbox(options: VodacomSandboxOptions): PayoutRail {
  const { apiKey, serviceProviderCode = VODACOM_TEST_SHORTCODE } = options;
  let key;
  try {
    key = createPublicKey({
      key: Buffer.from(options.publicKey, "base64"),
      format: "der",
      type: "spki",
    });
  } catch {
    throw new Error("VODACOM_MPESA_PUBLIC_KEY is not a public key; copy it again, on one line");
  }
  return vodacom({
    http: railHttp({ baseUrl: options.baseUrl ?? VODACOM_SANDBOX, timeoutMs: 20_000 }),
    // It never calls back.
    callbacks: callbackBook(
      "mpesa-tz",
      "https://callback.invalid",
      "vodacom never calls back, so this secret is never used",
    ),
    apiKey,
    serviceProviderCode,
    encrypt: (text) =>
      publicEncrypt({ key, padding: constants.RSA_PKCS1_PADDING }, Buffer.from(text)).toString(
        "base64",
      ),
    payInstead: VODACOM_TEST_NUMBER,
    account: `vodacom-sandbox/${createHash("sha256").update(apiKey).digest("hex").slice(0, 12)}`,
    // Vodacom does not say what its sandbox can take, so we go easy on it.
    limits: limitsOf("mpesa-tz", { perSecond: 2, concurrent: 2, callbackWithinS: null }),
  });
}
