// What is true of Safaricom's sandbox only. docs/sandboxes.md says how we know.
import { constants, createHmac, publicEncrypt } from "node:crypto";
import { callbackBook } from "./callbacks.ts";
import { daraja } from "./daraja.ts";
import { DARAJA_SANDBOX, railHttp } from "./http.ts";
import { limitsOf } from "./limits.ts";
import type { PayoutRail } from "./types.ts";

/**
 * Safaricom's own test number. Every sandbox payment goes to it, whoever it is
 * for: any other number may belong to somebody, and developers report that the
 * sandbox reaches real phones.
 */
export const DARAJA_TEST_PHONE = "254708374149";
/** One of the numbers that the sandbox lets pay out. The one for donations may not. */
export const DARAJA_TEST_SHORTCODE = "600992";

/**
 * From Safaricom's sandbox certificate (apicrypt.safaricom.co.ke, SHA-256
 * A5:42:C3:C6...76:47:66:F0). It ran out in 2016, and is the one that works.
 */
const SANDBOX_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqLcFdVcV7HdEOotsNLoM
PhD74CX1ejzcgfNuiJNy9pTySxbszRBCWxmok3Unul4rX/zyVD/6vDb9nbqRywZI
gR46UOn+tR3vGXXPX6igxgS6DYTaQV8W858yOGLuoYwRi5xeQJfczAMU4o+sCxlB
bMCqYs4nzW81fi8iF2OEUdrfJcbamhSnksdgfD/nomWy9MESAz1QufrOBnaRX2N0
CKsi8SNmzsghpfP15VLiIVV8YXPFKtd9sY37FpY28OKGjKG5wdije/bzFL8qEcPD
hqYGuVaGkhX1bkI0iH+UcFtYYrZv/Fyb5jRHXmNLiq4mMG0fMH8ENxNACFtRZTDI
IQIDAQAB
-----END PUBLIC KEY-----`;

/** The initiator's password, as Daraja wants it. */
export const darajaSecurityCredential = (password: string): string =>
  publicEncrypt(
    { key: SANDBOX_KEY, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(password, "utf8"),
  ).toString("base64");

export interface DarajaSandboxOptions {
  consumerKey: string;
  consumerSecret: string;
  initiatorName: string;
  initiatorPassword: string;
  shortcode?: string | undefined;
  /** Where Safaricom calls us back. It tells us nothing in any other way. */
  callbackBaseUrl: string;
  /** A stand-in on this machine, for tests. */
  baseUrl?: string;
}

/** M-Pesa in Kenya, through Safaricom's real sandbox. */
export function darajaSandbox(options: DarajaSandboxOptions): PayoutRail {
  const { consumerSecret, callbackBaseUrl, shortcode = DARAJA_TEST_SHORTCODE } = options;
  if (new URL(callbackBaseUrl).protocol !== "https:" && options.baseUrl === undefined) {
    throw new Error("Safaricom calls back over https only");
  }
  const callbackSecret = createHmac("sha256", consumerSecret)
    .update("uplifta daraja payouts")
    .digest("hex");
  return daraja({
    http: railHttp({ baseUrl: options.baseUrl ?? DARAJA_SANDBOX, timeoutMs: 20_000 }),
    callbacks: callbackBook("mpesa-ke", callbackBaseUrl, callbackSecret),
    consumerKey: options.consumerKey,
    consumerSecret,
    shortcode,
    initiatorName: options.initiatorName,
    securityCredential: darajaSecurityCredential(options.initiatorPassword),
    payInstead: DARAJA_TEST_PHONE,
    account: `daraja-sandbox/${shortcode}`,
    // Safaricom does not say what its sandbox can take, so we go easy on it.
    limits: limitsOf("mpesa-ke", { perSecond: 2, concurrent: 2 }),
  });
}
