// Africa's Talking's callbacks for the beneficiary's own channel (§2, §9.2
// KYB-7): the USSD menu, and text messages sent to us. Neither keeps the
// caller's number: registry-svc is told it once, to find whose it is.
// Not signed, so the address holds a secret, as for Daraja's (PLAN 2.7).
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Pool } from "@uplifta/db";
import { money, type CurrencyCode } from "@uplifta/money";
import { HttpProblem, type App, type ZodTypeProvider } from "@uplifta/service";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { NotOurCountry, type Caller, type Grievances } from "./people.ts";
import type { SendSms } from "./sms.ts";
import { TEXTS, languageOf, smsFiled, smsGrievance, ussd, type Facts } from "./ussd.ts";

/** The secret part of an address: `cbs_`, so that the logger hides it. */
export const callbackSecret = (secret: string, channel: "ussd" | "sms"): string =>
  `cbs_${createHmac("sha256", secret).update(`uplifta beneficiary ${channel}`).digest("hex")}`;

export interface ChannelOptions {
  pool: Pool;
  grievances: Grievances;
  send: SendSms;
  /** At least 32 characters: BENEFICIARY_CALLBACK_SECRET. */
  secret: string;
  helpNumber: string;
}

const ussdBody = z.object({
  sessionId: z.string().min(1).max(100),
  phoneNumber: z.string().min(7).max(20),
  text: z.string().max(1000).default(""),
});
const smsBody = z.object({
  id: z.string().min(1).max(100),
  from: z.string().min(7).max(20),
  text: z.string().max(2000).default(""),
});

async function lastPayment(pool: Pool, beneficiaryId: string): Promise<Facts["lastPayment"]> {
  const { rows } = await pool.query<{ amount: string; currency: string; at: Date }>(
    `SELECT amount::text, currency, created_at AS at FROM sms
      WHERE beneficiary_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [beneficiaryId],
  );
  const [last] = rows;
  if (last === undefined) return null;
  return { amount: money(BigInt(last.amount), last.currency as CurrencyCode), at: last.at };
}

export function channelRoutes(app: App, options: ChannelOptions): void {
  const { pool, grievances, send, secret, helpNumber } = options;
  if (secret.length < 32) throw new Error("BENEFICIARY_CALLBACK_SECRET is too short");
  const expected = {
    ussd: Buffer.from(callbackSecret(secret, "ussd")),
    sms: Buffer.from(callbackSecret(secret, "sms")),
  };
  const requireSecret = (request: FastifyRequest, channel: "ussd" | "sms") => {
    const given = Buffer.from((request.params as { secret: string }).secret);
    const ours = expected[channel];
    if (given.length !== ours.length || !timingSafeEqual(given, ours)) {
      throw new HttpProblem(404, "not_found");
    }
  };

  void app.register((untyped, _options, done) => {
    const scope = untyped.withTypeProvider<ZodTypeProvider>();
    // Africa's Talking posts forms.
    scope.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string" },
      (_request, body, parsed) => {
        parsed(null, Object.fromEntries(new URLSearchParams(String(body))));
      },
    );
    const params = z.object({ secret: z.string().max(100) });

    scope.post(
      "/ussd/:secret",
      {
        config: { access: "public" },
        schema: { params, body: ussdBody, response: { 200: z.string() } },
      },
      async (request, reply) => {
        requireSecret(request, "ussd");
        const { sessionId, phoneNumber, text } = request.body;
        const say = (words: string) => reply.type("text/plain; charset=utf-8").send(words);
        let caller: Caller;
        try {
          caller = await grievances.caller(phoneNumber);
        } catch (error) {
          request.log.error({ err: error }, "could not find who calls");
          return say(`END ${TEXTS.en.later}`);
        }
        const language = languageOf(caller.beneficiary?.language);
        const t = TEXTS[language];
        if (caller.country === undefined) return say(`END ${t.notOurs}`);
        const { beneficiary } = caller;
        const step = ussd(text, {
          language,
          status: beneficiary?.status ?? null,
          lastPayment: beneficiary === null ? null : await lastPayment(pool, beneficiary.id),
          help: helpNumber,
        });
        if (!("file" in step)) return say(step.say);
        let answer: string;
        try {
          const { number, holding } = await grievances.file({
            channel: "ussd",
            sourceId: sessionId,
            phone: phoneNumber,
            ...step.file,
          });
          request.log.info({ kind: step.file.kind, holding }, "grievance filed by USSD");
          answer = t.filed(number, holding, step.file.kind === "staff_misconduct");
        } catch (error) {
          if (!(error instanceof NotOurCountry)) {
            request.log.error({ err: error }, "could not file a grievance");
          }
          answer = error instanceof NotOurCountry ? t.notOurs : t.later;
        }
        return say(`END ${answer}`);
      },
    );

    // Africa's Talking sends it again unless we answer 200. The grievance is
    // filed once per message; the answer goes again with each copy.
    scope.post(
      "/sms/incoming/:secret",
      {
        config: { access: "public" },
        schema: {
          params,
          body: smsBody,
          response: { 200: z.object({ received: z.literal(true) }) },
        },
      },
      async (request) => {
        requireSecret(request, "sms");
        const { id, from, text } = request.body;
        const { kind, words } = smsGrievance(text);
        let filed;
        try {
          filed = await grievances.file({ channel: "sms", sourceId: id, phone: from, kind, words });
        } catch (error) {
          if (error instanceof NotOurCountry) return { received: true as const };
          request.log.error({ err: error }, "could not file a grievance");
          throw new HttpProblem(503, "registry_unavailable");
        }
        request.log.info({ kind, holding: filed.holding }, "grievance filed by SMS");
        const caller = await grievances.caller(from).catch(() => undefined);
        const language = languageOf(caller?.beneficiary?.language);
        try {
          await send(from, smsFiled(language, filed.number, filed.holding, kind), id);
        } catch (error) {
          // The grievance stands; they can ask for its number by USSD.
          request.log.warn({ err: error }, "could not answer a text message");
        }
        return { received: true as const };
      },
    );
    done();
  });
}
