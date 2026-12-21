// Calls to a rail. Errors never quote what was sent or answered: both can
// hold phone numbers and names.
import { parse, toDecimalString, type CurrencyCode, type Money } from "@uplifta/money";
import type { z } from "zod";
import { RailUnclear, RailUnreachable } from "./types.ts";

/** The connection was never made, so nothing was sent. */
const NEVER_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

export interface Connection {
  baseUrl: string;
  timeoutMs?: number;
}
export interface Answer {
  status: number;
  /** Undefined if it is not JSON. */
  json: unknown;
}
export interface RailHttp {
  timeoutMs: number;
  send(
    path: string,
    request: { method?: string; headers?: Record<string, string>; body?: object },
  ): Promise<Answer>;
}

export const DARAJA_SANDBOX = "https://sandbox.safaricom.co.ke";
export const MTN_SANDBOX = "https://sandbox.momodeveloper.mtn.com";
export const VODACOM_SANDBOX = "https://openapi.m-pesa.com/sandbox";
/** The step that connects another provider's sandbox adds it here. */
const SANDBOXES: readonly string[] = [DARAJA_SANDBOX, MTN_SANDBOX, VODACOM_SANDBOX];

/** A sandbox, or the simulator: plain http, on this machine or under a container's name. */
function checkAddress(baseUrl: string): void {
  if (SANDBOXES.includes(baseUrl)) return;
  const { protocol, hostname } = new URL(baseUrl);
  if (protocol !== "http:" || !(hostname === "127.0.0.1" || /^[a-z][a-z0-9-]*$/.test(hostname))) {
    throw new Error("Uplifta's rails talk to sandboxes and the rail simulator only");
  }
}

export function railHttp({ baseUrl, timeoutMs = 12_000 }: Connection): RailHttp {
  checkAddress(baseUrl);
  return {
    timeoutMs,
    async send(path, { method = "GET", headers = {}, body }) {
      try {
        const response = await fetch(baseUrl + path, {
          method,
          headers: { ...headers, ...(body && { "content-type": "application/json" }) },
          ...(body && { body: JSON.stringify(body) }),
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await response.text();
        return { status: response.status, json: fromJson(text) };
      } catch (error) {
        const cause = error instanceof Error ? error.cause : undefined;
        const code = cause instanceof Error && "code" in cause ? String(cause.code) : "";
        if (NEVER_CONNECTED.has(code)) {
          throw new RailUnreachable("the rail is not there", { cause: error });
        }
        throw new RailUnclear("the rail did not answer", { cause: error });
      }
    },
  };
}

export function fromJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The answer in the shape we know, or undefined. */
export const read = <T extends z.ZodType>(schema: T, json: unknown): z.output<T> | undefined =>
  schema.safeParse(json).data;

export const unclear = ({ status }: Answer, what: string) =>
  new RailUnclear(`the rail answered ${what} with HTTP ${String(status)}`);

/** An amount a rail reports, in major units. One we cannot read is no amount at all. */
export function reported(value: unknown, currency: CurrencyCode): Money {
  if (typeof value === "string" || typeof value === "number") {
    try {
      return parse(String(value), currency);
    } catch {
      // Below.
    }
  }
  throw new RailUnclear("the rail reported an amount we cannot read");
}

/** Whole shillings, kwacha or pula, which is all that rails take. Undefined: it is not. */
export function wholeUnits(amount: Money): string | undefined {
  return /^(\d+)(?:\.0+)?$/.exec(toDecimalString(amount))?.[1];
}

export const basic = (user: string, password: string) =>
  `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

export interface Session {
  token(): Promise<string>;
  /** The rail no longer takes it. */
  forget(): void;
}

/** Signs in once for everybody, and again a minute before the token ends. */
export function session(signIn: () => Promise<{ token: string; expiresInS: number }>): Session {
  let current: Promise<{ token: string; until: number }> | undefined;
  return {
    async token() {
      for (;;) {
        const seen = current;
        const known = await seen?.catch(() => undefined);
        if (known !== undefined && known.until > Date.now()) return known.token;
        // Somebody else has begun to sign in while we waited.
        if (current !== seen) continue;
        current = signIn().then(({ token, expiresInS }) => ({
          token,
          until: Date.now() + Math.max(expiresInS - 60, 1) * 1000,
        }));
        return (await current).token;
      }
    },
    forget() {
      current = undefined;
    },
  };
}
