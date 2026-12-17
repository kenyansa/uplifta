import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseEnv, setEnvValue } from "./lib/local-env.ts";
import { SANDBOXES, checkSandbox, renewMtnUser, type Fetch } from "./lib/sandboxes.ts";
import { tunnelUrl } from "./lib/tunnel.ts";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const vodacomPublicKey = publicKey.export({ type: "spki", format: "der" }).toString("base64");

const ENV: Record<string, string> = {
  PAYPAL_CLIENT_ID: "paypal-id-value",
  PAYPAL_CLIENT_SECRET: "paypal-secret-value",
  DARAJA_CONSUMER_KEY: "daraja-key-value",
  DARAJA_CONSUMER_SECRET: "daraja-secret-value",
  MTN_MOMO_DISBURSEMENT_SUBSCRIPTION_KEY: "mtn-disbursement-value",
  MTN_MOMO_COLLECTION_SUBSCRIPTION_KEY: "mtn-collection-value",
  AIRTEL_CLIENT_ID: "airtel-id-value",
  AIRTEL_CLIENT_SECRET: "airtel-secret-value",
  VODACOM_MPESA_API_KEY: "vodacom-key-value",
  VODACOM_MPESA_PUBLIC_KEY: vodacomPublicKey,
  AFRICASTALKING_USERNAME: "sandbox",
  AFRICASTALKING_API_KEY: "at-key-value",
};

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

/** Every provider accepting its key, in the shape its sandbox answers with. */
const accepts = (call: Call): Response => {
  const { pathname } = new URL(call.url);
  if (pathname === "/v1_0/apiuser") return new Response(null, { status: 201 });
  if (pathname.endsWith("/apikey")) return Response.json({ apiKey: "generated" }, { status: 201 });
  if (pathname.endsWith("/getSession/")) return Response.json({ output_SessionID: "s" });
  if (pathname === "/version1/user") return Response.json({ UserData: { balance: "KES 0" } });
  return Response.json({ access_token: "t", expires_in: 3600 });
};

function recorder(answer: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetch: Fetch = (url, init = {}) => {
    const body = init.body;
    const call: Call = {
      url,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: typeof body === "string" ? body : "",
    };
    calls.push(call);
    return Promise.resolve(answer(call));
  };
  return { calls, fetch };
}

const checkAll = (env: Record<string, string>, fetch: Fetch) =>
  Promise.all(SANDBOXES.map((s) => checkSandbox(s, new Map(Object.entries(env)), fetch)));

describe("sandbox checks", () => {
  it("report OK when each provider accepts its key", async () => {
    const { fetch, calls } = recorder(accepts);
    const results = await checkAll(ENV, fetch);
    expect(results.map((r) => r.status)).toEqual(SANDBOXES.map(() => "ok"));
    expect(calls.length).toBeGreaterThanOrEqual(SANDBOXES.length);
  });

  it("only ever call sandbox hosts", async () => {
    const { fetch, calls } = recorder(accepts);
    await checkAll(ENV, fetch);
    expect([...new Set(calls.map((c) => new URL(c.url).host))].sort()).toEqual([
      "api-m.sandbox.paypal.com",
      "api.sandbox.africastalking.com",
      "openapi.m-pesa.com",
      "openapiuat.airtel.africa",
      "sandbox.momodeveloper.mtn.com",
      "sandbox.safaricom.co.ke",
    ]);
    const vodacom = calls.find((c) => c.url.includes("m-pesa.com"));
    expect(new URL(vodacom?.url ?? "").pathname).toMatch(/^\/sandbox\//);
  });

  it.each([["AFRICASTALKING_USERNAME", "my-real-app"]])(
    "refuse a live credential in %s without sending it",
    async (name, value) => {
      const { fetch, calls } = recorder(accepts);
      const sandbox = SANDBOXES.find((s) => s.variables.includes(name));
      if (sandbox === undefined) throw new Error(name);
      const result = await checkSandbox(
        sandbox,
        new Map(Object.entries({ ...ENV, [name]: value })),
        fetch,
      );
      expect(result.status).toBe("failed");
      expect(result.detail).toMatch(/sandbox|test/i);
      expect(calls).toEqual([]);
    },
  );

  it("make no call when a key is missing, and say which", async () => {
    const { fetch, calls } = recorder(accepts);
    const results = await checkAll({ DARAJA_CONSUMER_KEY: "x" }, fetch);
    expect(new Set(results.map((r) => r.status))).toEqual(new Set(["not set up"]));
    expect(results.find((r) => r.name.includes("Daraja"))?.detail).toContain(
      "DARAJA_CONSUMER_SECRET",
    );
    expect(calls).toEqual([]);
  });

  it("tell a refused key from an account that is waiting for approval", async () => {
    const refused = await checkAll(ENV, recorder(() => new Response("{}", { status: 401 })).fetch);
    expect(new Set(refused.map((r) => r.status))).toEqual(new Set(["failed"]));
    const waiting = await checkAll(ENV, recorder(() => new Response("{}", { status: 403 })).fetch);
    expect(new Set(waiting.map((r) => r.status))).toEqual(new Set(["pending approval"]));
  });

  it("do not take any 200 as success: the token must be there", async () => {
    const results = await checkAll(
      ENV,
      recorder(() => new Response("<html>", { status: 200 })).fetch,
    );
    expect(new Set(results.map((r) => r.status))).toEqual(new Set(["failed"]));
  });

  it("report a provider that is down instead of crashing", async () => {
    const down: Fetch = () => Promise.reject(new TypeError("fetch failed"));
    const results = await checkAll(ENV, down);
    expect(new Set(results.map((r) => r.status))).toEqual(new Set(["failed"]));
    expect(results[0]?.detail).toMatch(/no answer/i);
  });

  it("never print a credential, even when the provider sends it back", async () => {
    const echo = recorder((call) =>
      Response.json(
        {
          message: `bad key ${Object.values(ENV).join(" ")} ${call.headers.get("authorization") ?? ""}`,
        },
        { status: 400 },
      ),
    );
    const text = JSON.stringify(await checkAll(ENV, echo.fetch));
    for (const [name, value] of Object.entries(ENV)) {
      if (name !== "AFRICASTALKING_USERNAME") expect(text, name).not.toContain(value);
    }
    expect(text).not.toMatch(/Basic |Bearer /);
  });

  it("send Vodacom the API key encrypted with its public key", async () => {
    const { fetch, calls } = recorder(accepts);
    await checkAll(ENV, fetch);
    const bearer = calls.find((c) => c.url.includes("getSession"))?.headers.get("authorization");
    const encrypted = Buffer.from(bearer?.replace("Bearer ", "") ?? "", "base64");
    const decrypted = privateDecrypt(
      { key: privateKey, padding: constants.RSA_PKCS1_PADDING },
      encrypted,
    );
    expect(decrypted.toString()).toBe(ENV["VODACOM_MPESA_API_KEY"]);
  });

  it("say so when Vodacom's public key was pasted badly", async () => {
    const sandbox = SANDBOXES.find((s) => s.variables.includes("VODACOM_MPESA_PUBLIC_KEY"));
    if (sandbox === undefined) throw new Error("no Vodacom");
    const env = new Map(Object.entries({ ...ENV, VODACOM_MPESA_PUBLIC_KEY: "not a key" }));
    const result = await checkSandbox(sandbox, env, recorder(accepts).fetch);
    expect(result).toMatchObject({ status: "failed" });
    expect(result.detail).toContain("VODACOM_MPESA_PUBLIC_KEY");
  });
});

describe("MTN's API user", () => {
  const current = { user: "old-user", key: "old-key" };
  const signIn = (call: Call) => call.url.endsWith("/token/");

  it("is made if there is none, and tried out", async () => {
    const { calls, fetch } = recorder(accepts);
    const made = await renewMtnUser("subscription", { user: "", key: "" }, fetch);
    expect(made).toEqual({ user: calls[0]?.headers.get("x-reference-id"), key: "generated" });
    expect(calls.filter(signIn)).toHaveLength(1);
  });

  it("stays as long as it works: no other sees its payments", async () => {
    const { calls, fetch } = recorder(accepts);
    expect(await renewMtnUser("subscription", current, fetch)).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it("is replaced only if MTN refuses it, not if MTN is down", async () => {
    const answers = (status: number) =>
      recorder((call) =>
        signIn(call) && call.headers.get("authorization") === `Basic ${btoa("old-user:old-key")}`
          ? new Response("{}", { status })
          : accepts(call),
      );
    expect(await renewMtnUser("subscription", current, answers(401).fetch)).toMatchObject({
      key: "generated",
    });
    const down = answers(500);
    await expect(renewMtnUser("subscription", current, down.fetch)).rejects.toThrow("500");
    expect(down.calls).toHaveLength(1);
  });
});

describe("documentation", () => {
  const root = join(import.meta.dirname, "..");
  const example = parseEnv(readFileSync(join(root, ".env.example"), "utf8"));
  const guide = readFileSync(join(root, "docs", "sandboxes.md"), "utf8");

  it("every variable the checks read is in .env.example, empty, and in the guide", () => {
    for (const variable of SANDBOXES.flatMap((s) => s.variables)) {
      expect(example.get(variable), variable).toBe(
        variable === "AFRICASTALKING_USERNAME" ? "sandbox" : "",
      );
      expect(guide, variable).toContain(variable);
    }
  });
});

describe("tunnel", () => {
  it("finds the public address in cloudflared's output", () => {
    const line = "2026-12-15T09:00:00Z INF |  https://some-random-words.trycloudflare.com   |";
    expect(tunnelUrl(line)).toBe("https://some-random-words.trycloudflare.com");
    expect(tunnelUrl("INF Requesting new quick Tunnel on trycloudflare.com...")).toBeUndefined();
    expect(tunnelUrl("failed to request https://api.trycloudflare.com/tunnel")).toBeUndefined();
  });

  it("writes one .env value and leaves the rest as it was", () => {
    const before = "# keep\nA=1\nPUBLIC_CALLBACK_BASE_URL=\nB=$&\n";
    const after = setEnvValue(before, "PUBLIC_CALLBACK_BASE_URL", "https://x$1.example");
    expect(after).toBe("# keep\nA=1\nPUBLIC_CALLBACK_BASE_URL=https://x$1.example\nB=$&\n");
    expect(setEnvValue("A=1\n", "C", "2")).toBe("A=1\nC=2\n");
  });
});
