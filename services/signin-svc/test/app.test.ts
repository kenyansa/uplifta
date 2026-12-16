import { createTestAuth, whoMayCall, type TestAuth } from "@uplifta/auth/testing";
import { createDonorTokens, parsePrivateKey } from "@uplifta/auth";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { createSealer, type App } from "@uplifta/service";
import { createTestDatabase } from "@uplifta/test-utils";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { COOKIE, buildApp } from "../src/app.ts";
import { migrationSets } from "../src/server.ts";
import { LINKS_PER_HOUR, prune } from "../src/sign-in.ts";

let auth: TestAuth;
let pool: Pool;
let app: App;
let mailbox: { email: string; link: URL }[] = [];
let mailDown = false;
const lines: string[] = [];

beforeAll(async () => {
  auth = await createTestAuth();
  const url = await createTestDatabase(inject("pgUrl"), "signin_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "signin-test", max: 20 });
  app = buildApp({
    version: "test",
    logger: createLogger({
      service: "signin-svc",
      destination: { write: (line: string) => lines.push(line) },
    }),
    pool,
    sealer: createSealer("k".repeat(32), "donor-email"),
    siteUrl: "http://localhost:5171",
    deliver: (email, link) => {
      if (mailDown) return Promise.reject(new Error("mail is down"));
      mailbox.push({ email, link: new URL(link) });
      return Promise.resolve();
    },
    authenticate: auth.authenticatorOf("signin-svc"),
    tokens: createDonorTokens({ privateKey: parsePrivateKey(auth.privateKeyOf("signin-svc")) }),
  });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(() => {
  mailbox = [];
  mailDown = false;
});

const post = async (url: string, body?: object, cookie?: string) => {
  const response = await app.inject({
    method: "POST",
    url,
    headers: {
      authorization: `Bearer ${await auth.serviceToken("api-gateway", "signin-svc")}`,
      ...(cookie === undefined ? {} : { cookie: `other=1; ${COOKIE}=${cookie}` }),
    },
    ...(body === undefined ? {} : { payload: body }),
  });
  const header = String(response.headers["set-cookie"] ?? "");
  return {
    status: response.statusCode,
    body: response.body === "" ? undefined : response.json<{ token: string; email: string }>(),
    header,
    cookie: new RegExp(`^${COOKIE}=([^;]*)`).exec(header)?.[1],
  };
};
const secretOf = (link: URL | undefined) =>
  new URLSearchParams(link?.hash.slice(1)).get("link") ?? "";
async function linkFor(email: string): Promise<string> {
  expect((await post("/links", { email })).status).toBe(202);
  return secretOf(mailbox.at(-1)?.link);
}
async function signIn(email: string) {
  const session = await post("/session", { link: await linkFor(email) });
  expect(session.status).toBe(200);
  return { cookie: session.cookie ?? "", token: session.body?.token ?? "" };
}

it("signs a donor in by the link they were sent, to the same account each time", async () => {
  const first = await signIn("Ana@Example.org");
  const second = await signIn("ana@example.org");
  const [a, b] = [await auth.edge(first.token), await auth.edge(second.token)];
  expect(a).toMatchObject({ type: "user", roles: ["donor"], countries: [], programmes: [] });
  expect(b.id).toBe(a.id);
  expect((await auth.edge((await signIn("bob@example.org")).token)).id).not.toBe(a.id);
});

it("keeps the link's secret out of reach of servers, and the cookie out of reach of pages", async () => {
  await post("/links", { email: "ana2@example.org", next: "/give?amount=20" });
  const link = mailbox[0]?.link;
  expect(link?.origin).toBe("http://localhost:5171");
  expect(`${link?.pathname ?? ""}${link?.search ?? ""}`).toBe("/sign-in");
  expect(new URLSearchParams(link?.hash.slice(1)).get("next")).toBe("/give?amount=20");
  const { header } = await post("/session", { link: secretOf(link) });
  for (const part of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/api/sign-in/session"]) {
    expect(header).toContain(part);
  }
});

it("takes a link once, also from two clicks at the same moment", async () => {
  const link = await linkFor("twice@example.org");
  const tries = await Promise.all([1, 2, 3, 4].map(() => post("/session", { link })));
  expect(tries.map(({ status }) => status).sort()).toEqual([200, 410, 410, 410]);
});

it("refuses a link that is too old, or made up", async () => {
  const link = await linkFor("late@example.org");
  await pool.query("UPDATE links SET expires_at = now() - interval '1 s' WHERE used_at IS NULL");
  expect((await post("/session", { link })).status).toBe(410);
  expect((await post("/session", { link: "x".repeat(43) })).status).toBe(410);
});

it.each(["//evil.test", "/\\evil.test", "https://evil.test", "javascript:alert(1)", "/a#b"])(
  "does not send anyone on to %s",
  async (next) => {
    expect((await post("/links", { email: "a@example.org", next })).status).toBe(400);
    expect(mailbox).toHaveLength(0);
  },
);

it("stops after five links an hour to one address, and does not say so", async () => {
  // Several rounds, all at once: requests that overlap must still be counted.
  for (let round = 1; round <= 5; round++) {
    mailbox = [];
    const email = `flooded${String(round)}@example.org`;
    const asked = await Promise.all(Array.from({ length: 20 }, () => post("/links", { email })));
    expect(new Set(asked.map(({ status }) => status))).toEqual(new Set([202]));
    expect(mailbox).toHaveLength(LINKS_PER_HOUR);
  }
  await post("/links", { email: "someone-else@example.org" });
  expect(mailbox).toHaveLength(LINKS_PER_HOUR + 1);
});

it("says so when the email cannot be sent", async () => {
  mailDown = true;
  expect((await post("/links", { email: "down@example.org" })).status).toBe(503);
});

describe("a session", () => {
  it("is renewed with a new secret each time", async () => {
    const { cookie, token } = await signIn("renew@example.org");
    const renewed = await post("/session/refresh", undefined, cookie);
    expect(renewed.status).toBe(200);
    expect(renewed.body?.email).toBe("renew@example.org");
    expect(renewed.cookie).not.toBe(cookie);
    expect((await auth.edge(renewed.body?.token ?? "")).id).toBe((await auth.edge(token)).id);
    expect((await post("/session/refresh", undefined, renewed.cookie)).status).toBe(200);
  });

  it("survives two tabs renewing at once", async () => {
    const { cookie } = await signIn("tabs@example.org");
    const tabs = await Promise.all(
      [1, 2, 3].map(() => post("/session/refresh", undefined, cookie)),
    );
    expect(tabs.map(({ status }) => status)).toEqual([200, 200, 200]);
    const given = tabs.flatMap((tab) => (tab.cookie === undefined ? [] : [tab.cookie]));
    expect(given).toHaveLength(1);
    expect((await post("/session/refresh", undefined, given[0])).status).toBe(200);
  });

  it.each([1, 2, 5])(
    "ends for everyone when a secret replaced %i times ago turns up",
    async (n) => {
      const { cookie } = await signIn(`stolen${String(n)}@example.org`);
      let newer: string | undefined = cookie;
      for (let i = 0; i < n; i++) {
        ({ cookie: newer } = await post("/session/refresh", undefined, newer));
      }
      await pool.query("UPDATE session_secrets SET replaced_at = replaced_at - interval '31 s'");
      expect((await post("/session/refresh", undefined, cookie)).status).toBe(204);
      expect((await post("/session/refresh", undefined, newer)).status).toBe(204);
      const { rows } = await pool.query<{ reason: string | null }>(
        "SELECT end_reason AS reason FROM sessions ORDER BY created_at DESC LIMIT 1",
      );
      expect(rows).toEqual([{ reason: "copied" }]);
    },
  );

  it("ends when the donor signs out, or after its 30 days", async () => {
    const { cookie } = await signIn("out@example.org");
    const out = await post("/session/end", undefined, cookie);
    expect(out).toMatchObject({ status: 204, cookie: "" });
    expect((await post("/session/refresh", undefined, cookie)).status).toBe(204);

    const late = await signIn("old@example.org");
    await pool.query("UPDATE sessions SET expires_at = now() WHERE ended_at IS NULL");
    expect(await post("/session/refresh", undefined, late.cookie)).toMatchObject({
      status: 204,
      cookie: "",
    });
  });

  it("does not exist for a visitor, which is no error", async () => {
    expect((await post("/session/refresh")).status).toBe(204);
    expect((await post("/session/end")).status).toBe(204);
  });
});

it("keeps no secret and no address readable: not in the database, the events or the logs", async () => {
  const link = await linkFor("private@example.org");
  const { cookie } = await post("/session", { link });
  mailDown = true;
  await post("/links", { email: "private@example.org" });
  const stored: string[] = [];
  for (const table of ["accounts", "links", "sessions", "session_secrets", "outbox"]) {
    const { rows } = await pool.query<{ row: string }>(`SELECT t::text AS row FROM ${table} t`);
    stored.push(...rows.map(({ row }) => row));
  }
  const all = [...stored, ...lines].join("\n");
  expect(all).toContain("donor.signed_in");
  for (const secret of [link, cookie ?? "", "private@example.org"]) {
    expect(secret).not.toBe("");
    expect(all.toLowerCase()).not.toContain(secret.toLowerCase());
  }
});

it("forgets what can no longer be used", async () => {
  await linkFor("gone@example.org");
  await pool.query("UPDATE links SET expires_at = now() - interval '2 days'");
  await pool.query(
    "UPDATE sessions SET ended_at = now() - interval '8 days', end_reason = 'signed_out'",
  );
  await prune(pool);
  const { rows } = await pool.query<{ n: bigint }>(
    "SELECT (SELECT count(*) FROM links) + (SELECT count(*) FROM sessions) AS n",
  );
  expect(Number(rows[0]?.n)).toBe(0);
});

it.each(["/links", "/session", "/session/refresh", "/session/end"])(
  "answers only the gateway at %s",
  async (url) => {
    const allowed = await whoMayCall(auth, "signin-svc", async (headers) => {
      const response = await app.inject({ method: "POST", url, headers, payload: {} });
      return response.statusCode;
    });
    expect(allowed).toEqual({ users: [], services: ["api-gateway"], anonymous: false });
  },
);
