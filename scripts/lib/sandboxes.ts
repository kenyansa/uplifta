// Proves that each provider's sandbox accepts the keys in .env (PLAN 0.10).
// Facts about each provider, with sources, are in docs/sandboxes.md.
import { constants, createPublicKey, publicEncrypt, randomUUID } from "node:crypto";

export type Status = "ok" | "pending approval" | "failed" | "not set up";

export interface Result {
  name: string;
  status: Status;
  /** Safe to print: credentials are removed. */
  detail: string;
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface Sandbox {
  name: string;
  /** Variables in .env that the check needs. */
  variables: readonly string[];
  /** Why these values must not be sent, e.g. a live key. */
  refuse?: (get: (name: string) => string) => string | undefined;
  /** Resolves with what was proven; throws Rejected or any error. */
  check: (get: (name: string) => string, fetch: Fetch) => Promise<string>;
}

export class Rejected extends Error {
  readonly status: number;
  constructor(status: number, body: string) {
    super(`HTTP ${String(status)} ${body}`);
    this.status = status;
  }
}

const basic = (user: string, password: string) =>
  `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

/** Calls the provider and returns `field` from its answer, or throws. */
async function read(
  fetch: Fetch,
  url: string,
  field: string,
  init?: RequestInit,
): Promise<unknown> {
  const response = await fetch(url, init);
  const text = await response.text();
  if (!response.ok) throw new Rejected(response.status, text);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  // Some providers answer 200 with an error, or with a login page.
  if (typeof body !== "object" || body === null || !(field in body)) {
    throw new Error(`answered HTTP ${String(response.status)} without ${field}`);
  }
  return (body as Record<string, unknown>)[field];
}

const MTN = "https://sandbox.momodeveloper.mtn.com";

export interface MtnUser {
  user: string;
  key: string;
}

/** MTN has no fixed sandbox login: one is made from the subscription key. */
export async function createMtnUser(subscriptionKey: string, fetch: Fetch): Promise<MtnUser> {
  const subscription = { "Ocp-Apim-Subscription-Key": subscriptionKey };
  const user = randomUUID(); // version 4, which MTN requires
  const created = await fetch(`${MTN}/v1_0/apiuser`, {
    method: "POST",
    headers: { ...subscription, "X-Reference-Id": user, "Content-Type": "application/json" },
    // We ask MTN how a payment went, so it never calls back.
    body: JSON.stringify({ providerCallbackHost: "example.com" }),
  });
  if (!created.ok) throw new Rejected(created.status, await created.text());
  const key = await read(fetch, `${MTN}/v1_0/apiuser/${user}/apikey`, "apiKey", {
    method: "POST",
    headers: subscription,
  });
  return { user, key: String(key) };
}

/** Throws unless MTN lets this user in. */
export async function signInToMtn(
  product: "disbursement" | "collection",
  subscriptionKey: string,
  { user, key }: MtnUser,
  fetch: Fetch,
): Promise<void> {
  await read(fetch, `${MTN}/${product}/token/`, "access_token", {
    method: "POST",
    headers: { "Ocp-Apim-Subscription-Key": subscriptionKey, Authorization: basic(user, key) },
  });
}

/**
 * The API user that payouts are made with. One that still works is kept, since
 * MTN shows its payments to nobody else. Undefined: there is nothing to change.
 */
export async function renewMtnUser(
  subscriptionKey: string,
  current: MtnUser,
  fetch: Fetch,
): Promise<MtnUser | undefined> {
  if (current.user !== "" && current.key !== "") {
    try {
      await signInToMtn("disbursement", subscriptionKey, current, fetch);
      return undefined;
    } catch (error) {
      // Only a clear no. If MTN is down, the user may be fine.
      if (!(error instanceof Rejected) || error.status !== 401) throw error;
    }
  }
  const made = await createMtnUser(subscriptionKey, fetch);
  await signInToMtn("disbursement", subscriptionKey, made, fetch);
  return made;
}

function mtn(product: "disbursement" | "collection", variable: string): Sandbox {
  return {
    name: `MTN MoMo (${product})`,
    variables: [variable],
    check: async (get, fetch) => {
      await signInToMtn(product, get(variable), await createMtnUser(get(variable), fetch), fetch);
      return "API user created, token issued";
    },
  };
}

export const SANDBOXES: readonly Sandbox[] = [
  {
    name: "PayPal",
    variables: ["PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET"],
    check: async (get, fetch) => {
      await read(fetch, "https://api-m.sandbox.paypal.com/v1/oauth2/token", "access_token", {
        method: "POST",
        headers: {
          Authorization: basic(get("PAYPAL_CLIENT_ID"), get("PAYPAL_CLIENT_SECRET")),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
      });
      return "token issued";
    },
  },
  {
    name: "Safaricom Daraja",
    variables: ["DARAJA_CONSUMER_KEY", "DARAJA_CONSUMER_SECRET"],
    check: async (get, fetch) => {
      await read(
        fetch,
        "https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials",
        "access_token",
        {
          headers: {
            Authorization: basic(get("DARAJA_CONSUMER_KEY"), get("DARAJA_CONSUMER_SECRET")),
          },
        },
      );
      return "token issued";
    },
  },
  mtn("disbursement", "MTN_MOMO_DISBURSEMENT_SUBSCRIPTION_KEY"),
  mtn("collection", "MTN_MOMO_COLLECTION_SUBSCRIPTION_KEY"),
  {
    name: "Airtel Africa",
    variables: ["AIRTEL_CLIENT_ID", "AIRTEL_CLIENT_SECRET"],
    check: async (get, fetch) => {
      await read(fetch, "https://openapiuat.airtel.africa/auth/oauth2/token", "access_token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: get("AIRTEL_CLIENT_ID"),
          client_secret: get("AIRTEL_CLIENT_SECRET"),
          grant_type: "client_credentials",
        }),
      });
      return "token issued";
    },
  },
  {
    name: "Vodacom M-Pesa (Tanzania)",
    variables: ["VODACOM_MPESA_API_KEY", "VODACOM_MPESA_PUBLIC_KEY"],
    check: async (get, fetch) => {
      let key;
      try {
        key = createPublicKey({
          key: Buffer.from(get("VODACOM_MPESA_PUBLIC_KEY"), "base64"),
          format: "der",
          type: "spki",
        });
      } catch {
        throw new Error("VODACOM_MPESA_PUBLIC_KEY is not a public key; copy it again, on one line");
      }
      const encrypted = publicEncrypt(
        { key, padding: constants.RSA_PKCS1_PADDING },
        Buffer.from(get("VODACOM_MPESA_API_KEY")),
      ).toString("base64");
      await read(
        fetch,
        "https://openapi.m-pesa.com/sandbox/ipg/v2/vodacomTZN/getSession/",
        "output_SessionID",
        { headers: { Authorization: `Bearer ${encrypted}`, Origin: "*" } },
      );
      return "session issued";
    },
  },
  {
    name: "Africa's Talking",
    variables: ["AFRICASTALKING_USERNAME", "AFRICASTALKING_API_KEY"],
    refuse: (get) =>
      get("AFRICASTALKING_USERNAME") === "sandbox"
        ? undefined
        : 'AFRICASTALKING_USERNAME must be "sandbox". Nothing was sent',
    check: async (get, fetch) => {
      await read(
        fetch,
        "https://api.sandbox.africastalking.com/version1/user?username=sandbox",
        "UserData",
        { headers: { apiKey: get("AFRICASTALKING_API_KEY"), Accept: "application/json" } },
      );
      return "key accepted";
    },
  },
];

const TIMEOUT_MS = 20_000;

/** Checks one provider. Never throws, and never returns a credential. */
export async function checkSandbox(
  sandbox: Sandbox,
  env: ReadonlyMap<string, string>,
  fetch: Fetch,
): Promise<Result> {
  const get = (name: string) => env.get(name) ?? "";
  const result = (status: Status, detail: string): Result => ({
    name: sandbox.name,
    status,
    detail,
  });

  const missing = sandbox.variables.filter((name) => get(name) === "");
  if (missing.length > 0) return result("not set up", `needs ${missing.join(", ")}`);
  const refusal = sandbox.refuse?.(get);
  if (refusal !== undefined) return result("failed", refusal);

  try {
    const proven = await sandbox.check(get, (url, init) =>
      fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }),
    );
    return result("ok", proven);
  } catch (error) {
    if (error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError")) {
      return result("failed", "no answer: the sandbox is down, or there is no network");
    }
    // Providers quote the key they refused, so remove every value we hold.
    let detail = error instanceof Error ? error.message : String(error);
    // Before shortening: half a key must not survive the cut.
    for (const name of SANDBOXES.flatMap((s) => s.variables)) {
      if (get(name) !== "") detail = detail.replaceAll(get(name), "[hidden]");
    }
    detail = detail
      .replace(/\b(Basic|Bearer)\s+\S+/g, "[hidden]")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160);
    // 403: the key is known but may not use this yet.
    const waiting = error instanceof Rejected && error.status === 403;
    return result(waiting ? "pending approval" : "failed", detail);
  }
}
