// Files sent in parts, against a real Vault and Postgres (ADR-0010).
import { createHash } from "node:crypto";
import type { Role, ServiceName } from "@uplifta/auth";
import { createTestAuth, type TestAuth } from "@uplifta/auth/testing";
import { uuidV7 } from "@uplifta/contracts";
import { createPool, migrate, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import type { App } from "@uplifta/service";
import { createTestDatabase, startVault } from "@uplifta/test-utils";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { openVault, provisionVault, rotateKey } from "../../../scripts/lib/vault.ts";
import { buildApp } from "../src/app.ts";
import { PART_BYTES, rewrapFileKeys } from "../src/files.ts";
import { vaultKeys, type Keys } from "../src/keys.ts";
import { migrationSets } from "../src/server.ts";
import { noisy, picture, smaller } from "./pictures.ts";

// A Vault of its own: app.test.ts retires a key's old version in the shared one,
// and a file announced just before could then not be opened.
let vault: Awaited<ReturnType<typeof startVault>>;
let rootToken: string;
let keys: Keys;
const lines: string[] = [];
let auth: TestAuth;
let pool: Pool;
let app: App;

beforeAll(async () => {
  vault = await startVault();
  ({ rootToken } = await openVault(vault.url, undefined));
  // Under CI's load the container can take longer than a service waits (3 s);
  // these tests are about files, not about a slow Vault.
  keys = vaultKeys({
    address: vault.url,
    token: await provisionVault(vault.url, rootToken),
    timeoutMs: 15_000,
  });
  auth = await createTestAuth();
  const url = await createTestDatabase(inject("pgUrl"), "vault_svc");
  await migrate({ url, sets: migrationSets });
  pool = createPool({ url, applicationName: "vault-files-test", max: 10 });
  app = buildApp({
    version: "test",
    logger: createLogger({
      service: "vault-svc",
      destination: { write: (line: string) => lines.push(line) },
    }),
    pool,
    keys,
    authenticate: auth.authenticatorOf("vault-svc"),
  });
});
afterAll(async () => {
  await app.close();
  await pool.end();
  await vault.stop();
});
beforeEach(async () => {
  await pool.query("TRUNCATE files, file_parts, outbox");
  lines.length = 0;
});

interface FileView {
  token: string;
  parts: number;
  missing: number[];
  complete: boolean;
  code?: string;
  tokens?: string[];
  data?: string;
}
async function call(
  method: "GET" | "POST" | "PUT",
  url: string,
  payload?: object,
  as?: ServiceName,
) {
  const response = await app.inject({
    method,
    url,
    headers: {
      authorization: `Bearer ${await auth.serviceToken(as ?? "registry-svc", "vault-svc")}`,
    },
    ...(payload === undefined ? {} : { payload }),
  });
  return { status: response.statusCode, body: response.json<FileView>() };
}
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const announce = (bytes: Buffer, fields: object = {}) =>
  call("POST", "/files", {
    request_id: uuidV7(),
    country: "KE",
    kind: "photo",
    content_type: "image/jpeg",
    size: bytes.length,
    sha256: sha(bytes),
    ...fields,
  });
const part = (token: string, bytes: Buffer, n: number) =>
  call("PUT", `/files/${token}/parts/${String(n)}`, {
    data: bytes.subarray(n * PART_BYTES, (n + 1) * PART_BYTES).toString("base64"),
  });
async function send(bytes: Buffer, fields: object = {}): Promise<string> {
  const { body } = await announce(bytes, fields);
  for (const n of body.missing) await part(body.token, bytes, n);
  return body.token;
}
async function audited(action: string) {
  const { rows } = await pool.query<{ payload: { action: string; reason: string | null } }>(
    "SELECT payload->'payload' AS payload FROM outbox ORDER BY seq",
  );
  return rows.map(({ payload }) => payload).filter((entry) => entry.action === action);
}

describe("a file in parts", () => {
  it("is complete once all parts came, in any order and twice, and readable nowhere", async () => {
    // Noise does not compress: enough for three parts and more.
    const photo = noisy(900, 700);
    const { status, body } = await announce(photo);
    expect(status).toBe(201);
    expect(body.parts).toBeGreaterThanOrEqual(3);
    expect(body.missing).toEqual(Array.from({ length: body.parts }, (_, n) => n));

    const last = body.parts - 1;
    expect((await part(body.token, photo, last)).body.missing).not.toContain(last);
    await part(body.token, photo, last);
    for (let n = 0; n < last; n++) {
      const { status: answered, body: now } = await part(body.token, photo, n);
      expect(answered, JSON.stringify(now)).toBe(200);
      expect(now.complete).toBe(n === last - 1);
    }
    const { rows } = await pool.query<{ sealed: Buffer }>("SELECT sealed FROM file_parts");
    const all = Buffer.concat(rows.map(({ sealed }) => sealed));
    expect(all.includes(photo.subarray(1000, 1064))).toBe(false);
    expect(await audited("vault.file_stored")).toHaveLength(1);
    expect(lines.join("\n")).not.toContain(photo.subarray(0, 32).toString("base64"));
  });

  it("gives the same token and what is missing to the same request again", async () => {
    const request_id = uuidV7();
    const photo = picture(2);
    const first = await announce(photo, { request_id });
    const again = await announce(photo, { request_id });
    expect(again.status).toBe(200);
    expect(again.body.token).toBe(first.body.token);
    expect(again.body.missing).toEqual([0]);
    const other = await announce(picture(3), { request_id });
    expect(other.status).toBe(422);
    expect(other.body.code).toBe("request_id_reused");
  });

  it("is refused whole if the parts do not add up to its hash, and can be sent again", async () => {
    const photo = picture(4);
    const { body } = await announce(photo);
    const wrong = Buffer.from(photo);
    wrong[100] = (wrong[100] ?? 0) ^ 0xff;
    const refused = await part(body.token, wrong, 0);
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe("file_does_not_match");
    expect((await call("GET", `/files/${body.token}`)).body.missing).toEqual([0]);
    expect((await part(body.token, photo, 0)).body.complete).toBe(true);
    expect(await audited("vault.file_refused")).toHaveLength(1);
  });

  it("is refused as a photo if it is no JPEG", async () => {
    const text = Buffer.from("this is not a photo");
    const token = await announce(text).then(({ body }) => body.token);
    const { status, body } = await part(token, text, 0);
    expect(status).toBe(422);
    expect(body.code).toBe("not_a_photo");
  });

  it("takes only parts of the right size and number, and kinds of the right type", async () => {
    const photo = picture(5);
    const { body } = await announce(photo);
    const short = await call("PUT", `/files/${body.token}/parts/0`, {
      data: photo.subarray(0, 100).toString("base64"),
    });
    expect(short.body.code).toBe("wrong_part_size");
    const beyond = await call("PUT", `/files/${body.token}/parts/1`, { data: "AAAA" });
    expect(beyond.body.code).toBe("no_such_part");
    expect((await announce(photo, { content_type: "image/png" })).body.code).toBe(
      "wrong_content_type",
    );
    expect((await announce(photo, { size: 3 * 1024 * 1024 })).body.code).toBe("file_too_big");
  });

  it("is only for the registry to store", async () => {
    const { status } = await call(
      "POST",
      "/files",
      {
        request_id: uuidV7(),
        country: "KE",
        kind: "photo",
        content_type: "image/jpeg",
        size: 1,
        sha256: sha(Buffer.from("x")),
      },
      "payout-svc",
    );
    expect(status).toBe(403);
  });
});

describe("reading a file", () => {
  it("gives a record back to the registry, and nobody a photo, all on the audit trail", async () => {
    const record = Buffer.from(JSON.stringify({ kind: "household", members: 4 }));
    const token = await send(record, { kind: "record", content_type: "application/json" });
    const reason = "A risk analyst released record 0193";
    const read = await call("POST", `/files/${token}/read`, { reason });
    expect(read.status).toBe(200);
    expect(Buffer.from(read.body.data ?? "", "base64").equals(record)).toBe(true);
    expect((await audited("vault.file_read")).map((entry) => entry.reason)).toEqual([reason]);

    const photo = await send(picture(6));
    const refused = await call("POST", `/files/${photo}/read`, { reason });
    expect(refused.status).toBe(403);
    expect(await audited("vault.file_read_refused")).toHaveLength(1);
    expect((await call("POST", `/files/${token}/read`, { reason }, "payout-svc")).status).toBe(403);
  });

  it("does not give a file that is not complete", async () => {
    const record = Buffer.from("{}");
    const { body } = await announce(record, { kind: "record", content_type: "application/json" });
    const read = await call("POST", `/files/${body.token}/read`, {
      reason: "Released by somebody",
    });
    expect(read.status).toBe(404);
  });
});

describe("the same photo", () => {
  it("is found again, made smaller, in the same country only", async () => {
    const photo = picture(7);
    const first = await send(photo);
    const again = await send(smaller(photo, 2, 40));
    const elsewhere = await send(photo, { country: "MW" });
    await send(picture(8));
    const { body } = await call("POST", "/photos/same", { photo_token: again });
    expect(body.tokens).toEqual([first]);
    expect((await call("POST", "/photos/same", { photo_token: elsewhere })).body.tokens).toEqual(
      [],
    );
    expect(await audited("vault.photos_compared")).toHaveLength(2);
  });
});

describe("keys", () => {
  it("are wrapped again after a rotation, and the file still opens", async () => {
    const record = Buffer.from('{"a":1}');
    const token = await send(record, { kind: "record", content_type: "application/json" });
    const version = await rotateKey(vault.url, rootToken);
    expect(await rewrapFileKeys({ pool, keys })).toBe(1);
    const { rows } = await pool.query<{ key_version: number }>("SELECT key_version FROM files");
    expect(rows[0]?.key_version).toBe(version);
    const read = await call("POST", `/files/${token}/read`, { reason: "After the rotation" });
    expect(Buffer.from(read.body.data ?? "", "base64").equals(record)).toBe(true);
  });
});

describe("a photo or consent evidence", () => {
  const asStaff = async (role: Role, token: string, countries = ["KE"]) => {
    const response = await app.inject({
      method: "POST",
      url: `/files/${token}/read`,
      headers: {
        authorization: `Bearer ${await auth.userContext(
          { id: `${role}-1`, roles: [role], countries, programmes: ["*"] },
          "vault-svc",
        )}`,
      },
      payload: { reason: "Two families with one photo" },
    });
    return { status: response.statusCode, body: response.json<FileView>(), response };
  };

  it("is shown to verifiers and risk analysts where they work, with a reason, on the trail", async () => {
    const photo = picture(5);
    const token = await send(photo);
    for (const role of ["verifier", "risk_analyst"] as const) {
      const { status, body, response } = await asStaff(role, token);
      expect(status).toBe(200);
      expect(Buffer.from(body.data ?? "", "base64").equals(photo)).toBe(true);
      expect(response.headers["cache-control"]).toBe("no-store");
    }
    const reads = await audited("vault.file_read");
    expect(reads.map(({ reason }) => reason)).toEqual([
      "Two families with one photo",
      "Two families with one photo",
    ]);
  });

  it("is shown to nobody else, nor out of their country, and each try is audited", async () => {
    const token = await send(picture(6));
    for (const role of ["field_officer", "programme_manager", "auditor", "admin"] as const) {
      expect((await asStaff(role, token)).status, role).toBe(403);
    }
    expect((await asStaff("verifier", token, ["MW"])).status).toBe(403);
    expect(await audited("vault.file_read_refused")).toHaveLength(1);
    // A held record is for the registry alone.
    const record = Buffer.from(JSON.stringify({ kind: "household" }));
    const kept = await send(record, { kind: "record", content_type: "application/json" });
    expect((await asStaff("verifier", kept)).status).toBe(403);
  });
});
