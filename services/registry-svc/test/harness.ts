// The service with stand-ins for the others, and people who use it.
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import type { Role } from "@uplifta/auth";
import { createTestAuth } from "@uplifta/auth/testing";
import { isUuidV7, uuidV7 } from "@uplifta/contracts";
import { createPool, migrate } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { HttpProblem } from "@uplifta/service";
import { createTestDatabase } from "@uplifta/test-utils";
import { inject } from "vitest";
import { signedText, type Registration } from "../src/agents.ts";
import { buildApp } from "../src/app.ts";
import { migrationSets } from "../src/server.ts";
import type { AccountNames, IdRegistry, SimSwaps } from "../src/checks.ts";
import { PART_BYTES, type Vault, type VaultFile } from "../src/vault.ts";

/** In Siaya, and some 30 kilometres from there. */
export const NAME = "Achieng Quillfeather";
export const HOME = "-0.060700,34.288100";
export const ELSEWHERE = "-0.300000,34.500000";
/** The resolution 7 cell around HOME: about five square kilometres. */
export { latLngToCell } from "h3-js";

/**
 * Files as the vault keeps them: in parts, complete once they add up to the
 * hash. Photos are the same if their hashes are, or if a test says so.
 */
export function standInFiles() {
  const files = new Map<
    string,
    {
      kind: string;
      size: number;
      sha256: string;
      country: string;
      parts: Map<number, Buffer>;
      complete: boolean;
    }
  >();
  const byRequest = new Map<string, string>();
  /** Photos whose hashes are in one group are the same photo. */
  const twins = new Map<string, string>();
  const reads: { token: string; reason: string }[] = [];
  let down = false;
  /** Answers this many more calls, then none. */
  let answers = Infinity;
  const partsOf = (size: number) => Math.ceil(size / PART_BYTES);
  const status = (token: string): VaultFile => {
    const file = files.get(token);
    if (file === undefined) throw new HttpProblem(404, "not_found");
    const parts = partsOf(file.size);
    return {
      token,
      parts,
      missing: file.complete
        ? []
        : Array.from({ length: parts }, (_, n) => n).filter((n) => !file.parts.has(n)),
      complete: file.complete,
    };
  };
  const answer = <T>(work: () => T): Promise<T> => {
    if (down || answers-- <= 0) return Promise.reject(new Error("no answer"));
    try {
      return Promise.resolve(work());
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  };
  const methods: Pick<Vault, "startFile" | "fileStatus" | "putPart" | "readFile" | "samePhotos"> = {
    startFile: (file) =>
      answer(() => {
        const known = byRequest.get(file.requestId);
        if (known !== undefined) return status(known);
        const token = `tok_file_${createHash("sha256").update(file.requestId).digest("hex").slice(0, 32)}`;
        byRequest.set(file.requestId, token);
        files.set(token, {
          kind: file.kind,
          size: file.size,
          sha256: file.sha256,
          country: file.country,
          parts: new Map(),
          complete: false,
        });
        return status(token);
      }),
    fileStatus: (token) => answer(() => status(token)),
    putPart: (token, n, bytes) =>
      answer(() => {
        const file = files.get(token);
        if (file === undefined) throw new HttpProblem(404, "not_found");
        if (!file.parts.has(n)) file.parts.set(n, bytes);
        if (file.parts.size === partsOf(file.size) && !file.complete) {
          const whole = Buffer.concat(
            [...file.parts.entries()].sort(([a], [b]) => a - b).map(([, part]) => part),
          );
          if (createHash("sha256").update(whole).digest("hex") !== file.sha256) {
            file.parts.clear();
            throw new HttpProblem(422, "file_does_not_match");
          }
          file.complete = true;
        }
        return status(token);
      }),
    readFile: (token, reason) =>
      answer(() => {
        const file = files.get(token);
        if (file?.complete !== true) throw new HttpProblem(404, "not_found");
        reads.push({ token, reason });
        return Buffer.concat(
          [...file.parts.entries()].sort(([a], [b]) => a - b).map(([, part]) => part),
        );
      }),
    samePhotos: (token) =>
      answer(() => {
        const file = files.get(token);
        if (file === undefined) throw new HttpProblem(404, "not_found");
        const group = (sha: string) => twins.get(sha) ?? sha;
        return [...files.entries()]
          .filter(
            ([other, of]) =>
              other !== token &&
              of.kind === "photo" &&
              of.complete &&
              of.country === file.country &&
              group(of.sha256) === group(file.sha256),
          )
          .map(([other]) => other);
      }),
  };
  return {
    methods,
    files,
    twins,
    reads,
    set down(value: boolean) {
      down = value;
      answers = Infinity;
    },
    /** It goes away after so many more calls, as in the middle of a batch. */
    goneAfter(calls: number) {
      answers = calls;
    },
    clear() {
      files.clear();
      byRequest.clear();
      twins.clear();
      reads.length = 0;
      down = false;
      answers = Infinity;
    },
  };
}

/** Gives tokens like the real one: the same for the same request, and only then. */
function standInVault() {
  const requests = new Map<string, string>();
  const values = new Map<string, string>();
  /** What comparing with this value gives, where a test says so. */
  const scores = new Map<string, number>();
  const looks = {
    /** Whether it looks for duplicates at all; undefined is no answer. */
    looks: false as boolean | undefined,
    /** How alike anybody is to whoever has this name. */
    alike: new Map<string, number>(),
    complete: true,
    /** Whom it was told of as neighbours, each time. */
    near: [] as string[][],
  };
  const fileStore = standInFiles();
  const vault: Vault = {
    ...fileStore.methods,
    tokenise(requestId, _country, given) {
      // As vault-svc's schema does.
      if (!isUuidV7(requestId)) return Promise.reject(new HttpProblem(400, "validation_failed"));
      const before = requests.get(requestId);
      const now = JSON.stringify(given);
      if (before !== undefined && before !== now) {
        return Promise.reject(new HttpProblem(409, "id_conflict"));
      }
      requests.set(requestId, now);
      return Promise.resolve(
        given.map(({ kind, value }, n) => {
          const hash = createHash("sha256")
            .update(`${requestId}:${String(n)}`)
            .digest("hex");
          const token = `tok_${kind}_${hash.slice(0, 32)}`;
          values.set(token, value);
          return token;
        }),
      );
    },
    compare: (token, value) =>
      Promise.resolve(scores.get(value) ?? (values.get(token) === value ? 100 : 40)),
    equal: (token) =>
      looking(() => {
        const kind = token.slice(0, token.lastIndexOf("_"));
        return [...values.keys()].filter(
          (other) =>
            other !== token && other.startsWith(kind) && values.get(other) === values.get(token),
        );
      }, []),
    lookUp: (kind, _country, value) =>
      Promise.resolve(
        [...values].flatMap(([token, held]) =>
          token.startsWith(`tok_${kind}_`) && held === value ? [token] : [],
        ),
      ),
    samePlace: (token, among) =>
      looking(
        () => among.filter((other) => other !== token && values.get(other) === values.get(token)),
        [],
      ),
    similar: (token, near) =>
      looking(
        () => {
          looks.near.push([...near]);
          return {
            similar: [...values].flatMap(([other, value]) => {
              const score = looks.alike.get(value);
              return other === token || score === undefined ? [] : [{ token: other, score }];
            }),
            complete: looks.complete,
          };
        },
        { similar: [], complete: true },
      ),
  };
  function looking<T>(found: () => T, nothing: T): Promise<T> {
    if (looks.looks === undefined) return Promise.reject(new Error("no answer"));
    return Promise.resolve(looks.looks ? found() : nothing);
  }
  return { vault, values, scores, looks, fileStore };
}

export interface Who {
  id?: string;
  role: Role;
  countries?: string[];
  programmes?: string[];
}
export interface Answer {
  code?: string;
  /** Of a grievance. */
  words_token: string | null;
  grievances: { grievance_id: string }[];
  looked: boolean;
  eligible: number;
  not_eligible: number;
  rule_sets: { version: number; rules: object[] }[];
  decisions: {
    rule_set_version: number;
    eligible: boolean;
    rules: { rule: string; outcome: string }[];
  }[];
  duplicates: { beneficiary_id: string; why: string; score: number | null; status: string }[];
  verified_by: string | null;
  back_checks: { back_check_id: string; version: number; why: string; beneficiary_id: string }[];
  attempts: number;
  back_check_percent: number;
  min_name_score: number;
  version: number;
  status: string;
  held_from: string | null;
  in_census: boolean;
  registration_code: string | null;
  review_reasons: { reason: string }[];
  payout: { instrument_id: string; rail: string; name_check: string | null } | null;
  beneficiaries: { beneficiary_id: string }[];
  next: string | null;
  agents: { agent_id: string }[];
  areas: { area_id: string }[];
  template: string;
  announced_at: string | null;
}

export async function startHarness() {
  const auth = await createTestAuth();
  const url = await createTestDatabase(inject("pgUrl"), "registry_svc");
  await migrate({ url, sets: migrationSets });
  const pool = createPool({ url, applicationName: "registry-test", max: 10 });
  const lines: string[] = [];
  const { vault, values, scores, looks, fileStore } = standInVault();
  /** What the others say; null is nobody, and undefined is no answer. */
  const others: {
    person: Awaited<ReturnType<IdRegistry["find"]>> | undefined;
    account: Awaited<ReturnType<AccountNames["find"]>> | undefined;
    inSample: boolean;
    simSwap: Awaited<ReturnType<SimSwaps["find"]>> | undefined;
    percents: number[];
  } = {
    person: { fullName: NAME, dateOfBirth: "1987-06-05" },
    account: { account: "found", name: NAME },
    inSample: false,
    simSwap: null,
    percents: [],
  };
  const world = Object.assign(looks, others);
  const told = <T>(answer: T | undefined): Promise<T> =>
    answer === undefined ? Promise.reject(new Error("no answer")) : Promise.resolve(answer);
  const logger = createLogger({
    service: "registry-svc",
    destination: { write: (line: string) => lines.push(line) },
  });
  const app = buildApp({
    version: "test",
    logger,
    pool,
    vault,
    idRegistry: { find: () => told(world.person) },
    accountNames: { find: () => told(world.account) },
    simSwaps: { find: () => told(world.simSwap) },
    sampled: (percent) => {
      world.percents.push(percent);
      return world.inSample;
    },
    ledger: { openProgramme: () => Promise.resolve() },
    authenticate: auth.authenticatorOf("registry-svc"),
  });

  async function call(who: Who, method: "GET" | "POST" | "PUT", path: string, payload?: object) {
    const token = await auth.userContext(
      {
        id: who.id ?? who.role,
        roles: [who.role],
        countries: who.countries ?? ["KE"],
        programmes: who.programmes ?? ["*"],
      },
      "registry-svc",
    );
    const response = await app.inject({
      method,
      url: path,
      headers: { authorization: `Bearer ${token}` },
      ...(payload === undefined ? {} : { payload }),
    });
    return { http: response.statusCode, ...response.json<Answer>() };
  }

  const manager: Who = { role: "programme_manager" };
  const officer: Who = { role: "field_officer" };
  const verifier: Who = { role: "verifier" };
  const analyst: Who = { role: "risk_analyst" };

  async function programme(fields: object = {}): Promise<string> {
    const id = uuidV7();
    const made = await call(manager, "POST", "/programmes", {
      programme_id: id,
      name: `Programme ${id}`,
      country: "KE",
      ...fields,
    });
    if (made.http !== 201) throw new Error(`no programme: ${JSON.stringify(made)}`);
    return id;
  }

  const consent = (fields: object = {}) => ({
    language: "sw",
    method: "signature",
    statement: "sw-2026-12",
    evidence_sha256: "ab".repeat(32),
    given_at: "2026-12-10T08:00:00Z",
    ...fields,
  });
  const household = (fields: object = {}) => ({
    household_id: uuidV7(),
    beneficiary_id: uuidV7(),
    full_name: NAME,
    language: "sw",
    gps: HOME,
    members: 5,
    consent: consent(),
    ...fields,
  });
  const enrollment = (beneficiaryId: string, fields: object = {}) => ({
    enrollment_id: uuidV7(),
    beneficiary_id: beneficiaryId,
    full_name: NAME,
    national_id: "990000123",
    date_of_birth: "1987-06-05",
    gps: HOME,
    language: "sw",
    ...fields,
  });

  /** An agent that two people have let in. */
  async function agent(id = "agent-ke-1", country = "KE"): Promise<KeyObject> {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    await pool.query(
      `INSERT INTO agents (id, country, public_key, status, proposed_by, approved_by)
       VALUES ($1, $2, $3, 'approved', 'one', 'two')`,
      [id, country, publicKey.export({ format: "der", type: "spki" }).toString("base64")],
    );
    return privateKey;
  }
  const registration = (code: string | null, fields: Partial<Registration> = {}): Registration => ({
    registration_id: uuidV7(),
    agent_id: "agent-ke-1",
    registration_code: code ?? "",
    rail: "airtel-ke",
    number: "0199000001",
    ...fields,
  });
  async function register(
    key: KeyObject,
    body: Registration,
    { signed = body, token }: { signed?: Registration; token?: string } = {},
  ) {
    const response = await app.inject({
      method: "POST",
      url: "/payout-numbers",
      headers: {
        "x-uplifta-agent-signature": sign(null, Buffer.from(signedText(signed)), key).toString(
          "base64",
        ),
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      payload: body,
    });
    return { http: response.statusCode, ...response.json<Answer>() };
  }

  const person = (id: string) => call(verifier, "GET", `/beneficiaries/${id}`);
  const decide = async (who: Who, id: string, decision: string, version?: number) =>
    call(who, "POST", `/beneficiaries/${id}/decisions`, {
      decision,
      version: version ?? (await person(id)).version,
      reason: "Because the test says so",
    });

  /** Somebody who had nothing to do with them calls them. */
  async function callBack(
    id: string,
    outcome = "confirmed",
    who: Who = { role: "verifier", id: "caller" },
  ) {
    const { rows } = await pool.query<{ id: string; version: number }>(
      "SELECT id, version FROM back_checks WHERE beneficiary_id = $1 AND status = 'open'",
      [id],
    );
    return call(who, "POST", `/back-checks/${rows[0]?.id ?? uuidV7()}/results`, {
      outcome,
      version: rows[0]?.version ?? 1,
      reason: "Called them at home",
    });
  }

  return {
    app,
    logger,
    stores: { pool, vault, logger },
    fileStore,
    world,
    scores,
    callBack,
    auth,
    pool,
    lines,
    values,
    call,
    manager,
    officer,
    verifier,
    analyst,
    programme,
    consent,
    household,
    enrollment,
    agent,
    registration,
    register,
    person,
    decide,
    async clear() {
      await pool.query(
        `TRUNCATE grievances, eligibility_decisions, eligibility_rule_sets, duplicate_candidates, back_checks, id_checks, payout_instruments, agents, consents, review_reasons, beneficiaries, households,
                  programme_areas, programme_cycles, programmes, outbox, sync_feed, beneficiary_photos,
                  record_files, field_files, record_revisions, field_records, devices, beneficiary_history`,
      );
      lines.length = 0;
      fileStore.clear();
      values.clear();
      scores.clear();
      world.person = { fullName: NAME, dateOfBirth: "1987-06-05" };
      world.account = { account: "found", name: NAME };
      world.inSample = false;
      world.simSwap = null;
      world.percents.length = 0;
      world.looks = false;
      world.alike.clear();
      world.complete = true;
      world.near.length = 0;
    },
    async close() {
      await app.close();
      await pool.end();
    },
  };
}
export type Harness = Awaited<ReturnType<typeof startHarness>>;
