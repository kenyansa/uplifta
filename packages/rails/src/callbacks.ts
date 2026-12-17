// The addresses rails call us back at. They do not sign what they send, so
// every address holds a secret that only the rail is given, and that fits one
// payment only, where the rail takes an address per payment.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Rail } from "@uplifta/contracts";
import { CallbackRefused, type CallbackRequest } from "./types.ts";

/**
 * `result`: how a payment ended. `status`: the answer to our question about
 * one. `timeout`: the rail gave up on a request of ours.
 */
export const CALLBACK_KINDS = ["result", "status", "timeout"] as const;
export type CallbackKind = (typeof CALLBACK_KINDS)[number];

/** In place of the reference, for a rail that has one address for all payments. */
export const ANY = "any";

export interface CallbackBook {
  address(kind: CallbackKind, reference: string): string;
  /** Throws CallbackRefused for an address we did not give out. */
  check(params: CallbackRequest["params"]): CallbackKind;
}

export function callbackBook(rail: Rail, baseUrl: string, secret: string): CallbackBook {
  if (secret.length < 32) throw new Error("the callback secret is too short");
  const key = createHmac("sha256", secret).update("uplifta rail callbacks").digest();
  // `cbs_` is what the logger knows to leave out.
  const secretOf = (kind: string, reference: string) =>
    `cbs_${createHmac("sha256", key).update(`${rail}/${kind}/${reference}`).digest("hex")}`;
  return {
    address: (kind, reference) =>
      `${baseUrl}/${rail}/${kind}/${reference}/${secretOf(kind, reference)}`,
    check({ kind, reference, secret: given }) {
      const known = CALLBACK_KINDS.find((one) => one === kind);
      const [a, b] = [Buffer.from(given), Buffer.from(secretOf(kind, reference))];
      if (known === undefined || a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new CallbackRefused("not an address we gave out");
      }
      return known;
    },
  };
}
