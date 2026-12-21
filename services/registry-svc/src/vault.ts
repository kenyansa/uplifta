// Personal data goes to vault-svc, and only its tokens stay here (§5.5).
import type { PayoutCountry } from "@uplifta/contracts";
import { HttpProblem } from "@uplifta/service";
import { z } from "zod";

export type PiiKind =
  | "phone"
  | "account"
  | "national_id"
  | "full_name"
  | "date_of_birth"
  | "gps"
  | "grievance"
  | "allegation";

export type FileKind = "photo" | "consent_evidence" | "record";
/** What the vault has of a file (ADR-0010). */
export interface VaultFile {
  token: string;
  parts: number;
  /** Parts not there yet, by number from 0. */
  missing: number[];
  complete: boolean;
}
/** Parts are this big, but the last. */
export const PART_BYTES = 256 * 1024;

export interface Vault {
  /** A token for each value, in order. Safe to repeat with one `requestId`. */
  tokenise(
    requestId: string,
    country: PayoutCountry,
    values: readonly { kind: PiiKind; value: string }[],
  ): Promise<string[]>;
  /** How alike a value is to the one behind a token, from 0 to 100. Nothing is read. */
  compare(token: string, value: string): Promise<number>;
  /** The other tokens of the same phone, account or ID number. */
  equal(token: string): Promise<string[]>;
  /** The tokens of this phone, account or ID number in a country, by the blind index. */
  lookUp(
    kind: "phone" | "account" | "national_id",
    country: PayoutCountry,
    value: string,
  ): Promise<string[]>;
  /**
   * Who may be the same person as somebody, by their name's token: of those in
   * `near`, and of everybody in the country. Not complete if there are too many.
   */
  similar(
    nameToken: string,
    near: readonly string[],
  ): Promise<{ similar: { token: string; score: number }[]; complete: boolean }>;
  /** Which of these places are exactly the same point. */
  samePlace(locationToken: string, among: readonly string[]): Promise<string[]>;
  /** Announces a file. The same request id again says what is missing. */
  startFile(file: {
    requestId: string;
    country: PayoutCountry;
    kind: FileKind;
    contentType: string;
    size: number;
    sha256: string;
  }): Promise<VaultFile>;
  fileStatus(token: string): Promise<VaultFile>;
  putPart(token: string, n: number, bytes: Buffer): Promise<VaultFile>;
  /** A record, read back. On the audit trail with the reason. */
  readFile(token: string, reason: string): Promise<Buffer>;
  /** Other photos of the country that are this one. */
  samePhotos(photoToken: string): Promise<string[]>;
}

const answer = z.object({ tokens: z.array(z.object({ kind: z.string(), token: z.string() })) });
const similarPeople = z.object({
  similar: z.array(z.object({ name_token: z.string(), score: z.number().int().min(0).max(100) })),
  complete: z.boolean(),
});
const problem = z.object({ code: z.string() });
const fileAnswer = z.object({
  token: z.string(),
  parts: z.number().int(),
  missing: z.array(z.number().int()),
  complete: z.boolean(),
});
const fileOf = (body: unknown): VaultFile => fileAnswer.parse(body);
const FILE_PROBLEMS = new Set([
  "file_does_not_match",
  "not_a_photo",
  "wrong_part_size",
  "no_such_part",
  "wrong_content_type",
  "file_too_big",
]);

export function httpVault(options: {
  baseUrl: string;
  token: () => Promise<string>;
  timeoutMs?: number;
}): Vault {
  const { baseUrl, token, timeoutMs = 10_000 } = options;
  async function post(path: string, sent?: object, method = "POST"): Promise<unknown> {
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        authorization: `Bearer ${await token()}`,
        ...(sent === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(sent === undefined ? {} : { body: JSON.stringify(sent) }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body: unknown = await response.json();
    if (response.ok) return body;
    // Its code, never its text: what we sent was personal.
    const code = problem.safeParse(body).data?.code ?? "unknown";
    const message = `vault-svc refused: ${code}`;
    if (code === "invalid_value") throw new HttpProblem(400, code, message);
    if (code === "too_many_questions") throw new HttpProblem(503, "vault_busy", message);
    if (code === "request_id_reused") throw new HttpProblem(409, "id_conflict", message);
    // About a file the phone sent: it has to send it again, or another.
    if (FILE_PROBLEMS.has(code)) throw new HttpProblem(422, code, message);
    throw new Error(message);
  }
  return {
    async tokenise(requestId, country, values) {
      const body = await post("/tokens", { request_id: requestId, country, values });
      const { tokens } = answer.parse(body);
      if (tokens.length !== values.length || tokens.some((t, n) => t.kind !== values[n]?.kind)) {
        throw new Error("vault-svc gave other tokens than asked for");
      }
      return tokens.map((each) => each.token);
    },
    async compare(stored, value) {
      const body = await post(`/tokens/${stored}/compare`, { value });
      return z.object({ score: z.number().int().min(0).max(100) }).parse(body).score;
    },
    async lookUp(kind, country, value) {
      const body = await post("/tokens/lookup", { kind, country, value });
      return z.object({ tokens: z.array(z.string()) }).parse(body).tokens;
    },
    async equal(stored) {
      const body = await post(`/tokens/${stored}/equal`, {});
      return z.object({ tokens: z.array(z.string()) }).parse(body).tokens;
    },
    async samePlace(locationToken, among) {
      const body = await post("/places/same", { location_token: locationToken, among });
      return z.object({ tokens: z.array(z.string()) }).parse(body).tokens;
    },
    startFile: async (file) =>
      fileOf(
        await post("/files", {
          request_id: file.requestId,
          country: file.country,
          kind: file.kind,
          content_type: file.contentType,
          size: file.size,
          sha256: file.sha256,
        }),
      ),
    fileStatus: async (token) => fileOf(await post(`/files/${token}`, undefined, "GET")),
    putPart: async (token, n, bytes) =>
      fileOf(
        await post(`/files/${token}/parts/${String(n)}`, { data: bytes.toString("base64") }, "PUT"),
      ),
    async readFile(token, reason) {
      const body = await post(`/files/${token}/read`, { reason });
      return Buffer.from(z.object({ data: z.string() }).parse(body).data, "base64");
    },
    async samePhotos(photoToken) {
      const body = await post("/photos/same", { photo_token: photoToken });
      return z.object({ tokens: z.array(z.string()) }).parse(body).tokens;
    },
    async similar(nameToken, near) {
      const found = similarPeople.parse(
        await post("/people/similar", { name_token: nameToken, near }),
      );
      return {
        similar: found.similar.map((each) => ({ token: each.name_token, score: each.score })),
        complete: found.complete,
      };
    },
  };
}
