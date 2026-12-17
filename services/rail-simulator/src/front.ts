// What the simulated providers' APIs share: signing in, being slow, and not
// answering at all.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Rail } from "@uplifta/contracts";
import { toDecimalString } from "@uplifta/money";
import { simulatorCredential } from "@uplifta/rails";
import { HttpProblem, type App } from "@uplifta/service";
import type { FastifyReply, FastifyRequest } from "fastify";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { Callback, Compose, Payment, Simulator } from "./payments.ts";

export interface Front {
  app: App;
  simulator: Simulator;
  /** Waits as long as this rail takes to answer. */
  slow: (rail: Rail) => Promise<void>;
  /** Leaves the caller without an answer, until they give up. Return what it returns. */
  hang: (reply: FastifyReply) => FastifyReply;
  door: (provider: string) => Door;
}

export interface Door {
  /** Checks a provider's own sign-in: what a caller proves who they are with. */
  knows: (secret: string | undefined) => boolean;
  issue: () => string;
  /** For `preHandler`: only with what `issue` gave. */
  open: (request: FastifyRequest) => Promise<void>;
}

export interface Provider {
  rails: readonly Rail[];
  routes(front: Front): void;
  compose: Compose;
  /** Its statement of these payments, as a CSV file. */
  statement(payments: readonly Payment[], rail: Rail): string;
}

/** Providers answer in their own shapes, which the adapters check, not we. */
export const anything = z.record(z.string(), z.unknown());
export const reference = z.uuid();
/** Whole units, as a number or in a string. */
export const wholeAmount = z
  .union([z.string(), z.number().int()])
  .transform(String)
  .pipe(z.string().regex(/^[1-9]\d{0,14}$/));

const TOKEN_S = 3600;
const equal = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export const bearer = (request: FastifyRequest) =>
  /^Bearer (\S+)$/i.exec(request.headers.authorization ?? "")?.[1];
/** The password in a Basic header. */
export const password = (request: FastifyRequest) =>
  Buffer.from(/^Basic (\S+)$/i.exec(request.headers.authorization ?? "")?.[1] ?? "", "base64")
    .toString("utf8")
    .split(":")[1];

export function createFront(
  app: App,
  simulator: Simulator,
  { secret, hangMs = 60_000 }: { secret: string; hangMs?: number },
): Front {
  const hanging = new Set<FastifyReply>();
  const hangUp = (reply: FastifyReply) => {
    hanging.delete(reply);
    reply.raw.destroy();
  };
  // Nobody who waits for nothing holds up a shutdown.
  app.addHook("preClose", (done) => {
    for (const reply of hanging) hangUp(reply);
    done();
  });

  return {
    app,
    simulator,
    async slow(rail) {
      await sleep((await simulator.settings(rail)).latency_ms);
    },
    hang(reply) {
      void reply.hijack();
      hanging.add(reply);
      const timer = setTimeout(() => {
        hangUp(reply);
      }, hangMs);
      reply.raw.on("close", () => {
        clearTimeout(timer);
        hanging.delete(reply);
      });
      return reply;
    },
    door(provider) {
      const credential = simulatorCredential(secret, provider);
      const sign = (until: string) =>
        createHmac("sha256", credential).update(`token ${until}`).digest("hex");
      return {
        knows: (given) => given !== undefined && equal(given, credential),
        issue() {
          const until = String(Date.now() + TOKEN_S * 1000);
          return `${until}.${sign(until)}`;
        },
        // `async`, as Fastify takes a hook without a callback.
        // eslint-disable-next-line @typescript-eslint/require-await
        async open(request) {
          const [until = "", signature = ""] = (bearer(request) ?? "").split(".");
          if (!equal(signature, sign(until)) || Number(until) < Date.now()) {
            throw new HttpProblem(401, "invalid_token");
          }
        },
      };
    },
  };
}

export const ended = (callback: Callback, payment: Payment): Payment["ended"] =>
  callback.about === "progress" ? null : payment.ended;

export function known(payment: Payment | undefined): Payment {
  if (payment === undefined) throw new Error("a callback about a payment that does not exist");
  return payment;
}

export const decimal = (payment: Payment) => toDecimalString(payment.amount);
/** Without the zero cents: "1300". */
export const units = (payment: Payment) => decimal(payment).replace(/\.0+$/, "");

export function csv(rows: readonly (readonly string[])[]): string {
  const cell = (text: string) => (/[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);
  return rows.map((row) => `${row.map(cell).join(",")}\r\n`).join("");
}

/** `2026-12-17 09:30:00`, by the clocks of a place this many hours ahead of UTC. */
export const localTime = (at: Date, utcOffsetHours: number) =>
  new Date(at.getTime() + utcOffsetHours * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
