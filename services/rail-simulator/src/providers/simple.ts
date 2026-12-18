// TNM Mpamba, Orange Money and the banks publish no API, so this one is our own.
import { PAYOUT_CURRENCY, RAILS, moneyWire } from "@uplifta/contracts";
import { toMinorString } from "@uplifta/money";
import { HttpProblem } from "@uplifta/service";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import {
  anything,
  bearer,
  csv,
  decimal,
  ended,
  known,
  reference,
  type Provider,
} from "../front.ts";
import type { Payment } from "../payments.ts";

const RAILS_HERE = ["mpamba-mw", "orange-bw", "bank-ke", "bank-bw"] as const;
type SimpleRail = (typeof RAILS_HERE)[number];
const ROOT = "/simple/:rail";

const payee = z.union([
  z.strictObject({ phone: z.string().regex(/^\+\d{11,12}$/) }),
  z.strictObject({
    account: z.string().regex(/^[0-9A-Z]{5,34}$/),
    bank_code: z.string().regex(/^[A-Z0-9]{2,11}$/),
  }),
]);

/** The number, if it is of the kind that this rail pays to. */
function numberOf(rail: SimpleRail, to: z.output<typeof payee>): string {
  if ("phone" in to !== (RAILS[rail].pays === "phone")) throw new HttpProblem(400, "wrong_payee");
  return "phone" in to ? to.phone : `${to.bank_code} ${to.account}`;
}

const wire = (payment: Payment, end: Payment["ended"]) => ({
  reference: payment.reference,
  amount: { amount_minor: toMinorString(payment.amount), currency: payment.amount.currency },
  ...(end === null
    ? { status: "processing" }
    : end === "paid"
      ? { status: "paid", receipt: payment.receipt }
      : { status: "failed", failure: end }),
});

export const simple: Provider = {
  rails: RAILS_HERE,

  routes({ app, simulator, slow, hang, door }) {
    const doors = new Map(RAILS_HERE.map((rail) => [rail, door(rail)]));
    const response = { 200: anything, 202: anything, 404: anything, 409: anything };
    const params = z.object({ rail: z.enum(RAILS_HERE) });
    /** An API key for each rail. */
    const enter = (rail: SimpleRail, request: FastifyRequest) => {
      if (doors.get(rail)?.knows(bearer(request)) !== true) {
        throw new HttpProblem(401, "invalid_key");
      }
    };

    app.post(
      `${ROOT}/payments`,
      {
        config: { access: "public" },
        schema: {
          params,
          body: z.object({
            reference,
            amount: moneyWire,
            to: payee,
            callback_url: z.string(),
          }),
          response,
        },
      },
      async (request, reply) => {
        const { rail } = request.params;
        enter(rail, request);
        await slow(rail);
        const { amount, to, callback_url } = request.body;
        if (amount.currency !== PAYOUT_CURRENCY[RAILS[rail].country]) {
          throw new HttpProblem(400, "invalid_amount");
        }
        const { taken, answer } = await simulator.pay({
          rail,
          reference: request.body.reference,
          amount,
          number: numberOf(rail, to),
          callbackUrl: callback_url,
          reportsProgress: true,
        });
        if (answer === "lost") return hang(reply);
        if (taken === "duplicate") return reply.code(409).send({ error: "duplicate_reference" });
        return reply.code(202).send({ status: "processing" });
      },
    );

    app.get(
      `${ROOT}/payments/:id`,
      {
        config: { access: "public" },
        schema: { params: params.extend({ id: reference }), response },
      },
      async (request, reply) => {
        const { rail, id } = request.params;
        enter(rail, request);
        await slow(rail);
        const payment = await simulator.find(rail, id);
        return payment === undefined
          ? reply.code(404).send({ error: "payment_not_found" })
          : wire(payment, payment.ended);
      },
    );

    app.post(
      `${ROOT}/name-lookups`,
      { config: { access: "public" }, schema: { params, body: payee, response } },
      async (request, reply) => {
        const { rail } = request.params;
        enter(rail, request);
        await slow(rail);
        const settings = await simulator.settings(rail);
        if (simulator.happens(settings.unknown_accounts)) {
          return reply.code(404).send({ error: "account_not_found" });
        }
        const number = numberOf(rail, request.body);
        return { name: await simulator.nameOf(number, simulator.happens(settings.wrong_names)) };
      },
    );
  },

  compose(callback, payment) {
    const found = known(payment);
    return { method: "POST", body: wire(found, ended(callback, found)) };
  },

  statement: (payments) =>
    csv([
      ["receipt", "reference", "paid_at", "name", "amount", "currency"],
      ...payments.map((payment) => [
        payment.receipt,
        payment.reference,
        payment.settlesAt.toISOString(),
        payment.accountName,
        decimal(payment),
        payment.amount.currency,
      ]),
    ]),
};
