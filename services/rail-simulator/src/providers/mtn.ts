// Like MTN MoMo Disbursements.
import { PAYOUT_CURRENCY } from "@uplifta/contracts";
import { parse } from "@uplifta/money";
import { z } from "zod";
import {
  anything,
  csv,
  ended,
  known,
  localTime,
  password,
  reference,
  units,
  wholeAmount,
  type Provider,
} from "../front.ts";
import type { Payment } from "../payments.ts";

const RAIL = "mtn-ug";
const ROOT = "/mtn/disbursement";
const REASONS = {
  insufficient_float: "NOT_ENOUGH_FUNDS",
  account_not_found: "PAYEE_NOT_FOUND",
} as const;

const transfer = (payment: Payment, end: Payment["ended"]) => ({
  amount: units(payment),
  currency: payment.amount.currency,
  externalId: payment.reference,
  ...(end === null
    ? { status: "PENDING" }
    : end === "paid"
      ? { status: "SUCCESSFUL", financialTransactionId: payment.receipt }
      : { status: "FAILED", reason: REASONS[end] }),
});

export const mtn: Provider = {
  rails: [RAIL],

  routes({ app, simulator, slow, hang, door }) {
    const { knows, issue, open } = door("mtn");
    const response = { 200: anything, 202: anything, 401: anything, 404: anything, 409: anything };
    const keyed = z.looseObject({ "ocp-apim-subscription-key": z.string().min(1) });
    const missing = { code: "RESOURCE_NOT_FOUND", message: "Requested resource was not found." };

    app.post(
      `${ROOT}/token/`,
      { config: { access: "public" }, schema: { headers: keyed, response } },
      async (request, reply) => {
        await slow(RAIL);
        if (!knows(password(request))) return reply.code(401).send({ error: "login_failed" });
        return { access_token: issue(), token_type: "access_token", expires_in: 3600 };
      },
    );

    app.post(
      `${ROOT}/v1_0/transfer`,
      {
        config: { access: "public" },
        preHandler: open,
        schema: {
          headers: keyed.extend({
            // Only version 4, as at MTN.
            "x-reference-id": z.uuidv4(),
            "x-target-environment": z.literal("sandbox"),
            "x-callback-url": z.string(),
          }),
          body: z.object({
            amount: wholeAmount,
            currency: z.literal("UGX"),
            externalId: z.string(),
            payee: z.object({
              partyIdType: z.literal("MSISDN"),
              partyId: z.string().regex(/^256\d{9}$/),
            }),
          }),
          response,
        },
      },
      async (request, reply) => {
        await slow(RAIL);
        const { amount, payee } = request.body;
        const { taken, answer } = await simulator.pay({
          rail: RAIL,
          reference: request.headers["x-reference-id"],
          amount: parse(amount, PAYOUT_CURRENCY.UG),
          number: payee.partyId,
          callbackUrl: request.headers["x-callback-url"],
          reportsProgress: true,
        });
        if (answer === "lost") return hang(reply);
        if (taken === "duplicate") {
          return reply.code(409).send({
            code: "RESOURCE_ALREADY_EXIST",
            message: "Duplicated reference id. Creation of resource failed.",
          });
        }
        return reply.code(202).send({});
      },
    );

    app.get(
      `${ROOT}/v1_0/transfer/:id`,
      {
        config: { access: "public" },
        preHandler: open,
        schema: { params: z.object({ id: reference }), headers: keyed, response },
      },
      async (request, reply) => {
        await slow(RAIL);
        const payment = await simulator.find(RAIL, request.params.id);
        return payment === undefined
          ? reply.code(404).send(missing)
          : transfer(payment, payment.ended);
      },
    );

    const holder = {
      config: { access: "public" },
      preHandler: open,
      schema: {
        params: z.object({ msisdn: z.string().regex(/^256\d{9}$/) }),
        headers: keyed,
        response,
      },
    } as const;
    app.get(`${ROOT}/v1_0/accountholder/msisdn/:msisdn/active`, holder, async (_request, reply) => {
      await slow(RAIL);
      const { unknown_accounts } = await simulator.settings(RAIL);
      return simulator.happens(unknown_accounts) ? reply.code(404).send(missing) : { result: true };
    });

    app.get(`${ROOT}/v1_0/accountholder/msisdn/:msisdn/basicuserinfo`, holder, async (request) => {
      await slow(RAIL);
      const { wrong_names } = await simulator.settings(RAIL);
      const name = await simulator.nameOf(request.params.msisdn, simulator.happens(wrong_names));
      const [given_name, ...others] = name.split(" ");
      const family_name = others.join(" ");
      return { sub: "0", given_name, family_name };
    });
  },

  compose(callback, payment) {
    const found = known(payment);
    return { method: "PUT", body: transfer(found, ended(callback, found)) };
  },

  statement: (payments) =>
    csv([
      ["Id", "External id", "Date", "Status", "Type", "To name", "Amount", "Currency"],
      ...payments.map((payment) => [
        payment.receipt,
        payment.reference,
        localTime(payment.settlesAt, 3),
        "Successful",
        "Transfer",
        payment.accountName,
        units(payment),
        payment.amount.currency,
      ]),
    ]),
};
