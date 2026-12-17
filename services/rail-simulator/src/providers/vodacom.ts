// Like Vodacom's M-Pesa Open API: it pays while the caller waits, and never calls back.
import { PAYOUT_CURRENCY } from "@uplifta/contracts";
import { parse } from "@uplifta/money";
import { z } from "zod";
import {
  anything,
  bearer,
  csv,
  decimal,
  localTime,
  reference,
  wholeAmount,
  type Provider,
} from "../front.ts";

const RAIL = "mpesa-tz";
const ROOT = "/vodacom/ipg/v2/vodacomTZN";
const FAILURES = {
  insufficient_float: ["INS-2006", "Insufficient balance"],
  account_not_found: ["INS-2051", "MSISDN invalid"],
} as const;
const say = (code: string, text: string) => ({
  output_ResponseCode: code,
  output_ResponseDesc: text,
});

export const vodacom: Provider = {
  rails: [RAIL],

  routes({ app, simulator, slow, hang, door }) {
    const { knows, issue, open } = door("vodacom");
    const response = { 200: anything, 201: anything, 400: anything, 401: anything, 409: anything };

    app.get(
      `${ROOT}/getSession/`,
      { config: { access: "public" }, schema: { response } },
      async (request, reply) => {
        await slow(RAIL);
        // The real one wants this key encrypted with its public key.
        return knows(bearer(request))
          ? { ...say("INS-0", "Request processed successfully"), output_SessionID: issue() }
          : reply.code(401).send({ output_error: "Invalid API Key" });
      },
    );

    app.post(
      `${ROOT}/b2cPayment/`,
      {
        config: { access: "public" },
        preHandler: open,
        schema: {
          body: z.object({
            input_Amount: wholeAmount,
            input_Country: z.literal("TZN"),
            input_Currency: z.literal("TZS"),
            input_CustomerMSISDN: z.string().regex(/^255\d{9}$/),
            input_ServiceProviderCode: z.string().min(1),
            input_ThirdPartyConversationID: reference,
            input_TransactionReference: z.string().min(1),
          }),
          response,
        },
      },
      async (request, reply) => {
        await slow(RAIL);
        const id = request.body.input_ThirdPartyConversationID;
        const result = await simulator.pay({
          rail: RAIL,
          reference: id,
          amount: parse(request.body.input_Amount, PAYOUT_CURRENCY.TZ),
          number: request.body.input_CustomerMSISDN,
          atOnce: true,
        });
        if (result.answer === "lost") return hang(reply);
        if (result.taken === "duplicate") {
          return reply.code(409).send(say("INS-10", "Duplicate Transaction"));
        }
        const { ended, receipt } = result.payment;
        if (ended === null) throw new Error("this rail pays at once");
        if (ended !== "paid") {
          const [code, text] = FAILURES[ended];
          return reply.code(400).send(say(code, text));
        }
        return reply.code(201).send({
          ...say("INS-0", "Request processed successfully"),
          output_TransactionID: receipt,
          output_ThirdPartyConversationID: id,
        });
      },
    );

    app.get(
      `${ROOT}/queryTransactionStatus/`,
      {
        config: { access: "public" },
        preHandler: open,
        schema: { querystring: z.object({ input_QueryReference: reference }), response },
      },
      async (request, reply) => {
        await slow(RAIL);
        const payment = await simulator.find(RAIL, request.query.input_QueryReference);
        if (payment === undefined) return reply.code(400).send(say("INS-23", "Unknown Status"));
        return {
          ...say("INS-0", "Request processed successfully"),
          output_ThirdPartyConversationID: payment.reference,
          output_ResponseTransactionStatus: payment.ended === "paid" ? "Completed" : "Failed",
          ...(payment.ended === "paid" ? { output_TransactionID: payment.receipt } : {}),
        };
      },
    );
  },

  compose() {
    throw new Error("this rail never calls back");
  },

  statement: (payments) =>
    csv([
      [
        "Receipt No.",
        "Completion Time",
        "Details",
        "Transaction Status",
        "Withdrawn",
        "Third Party Conversation ID",
      ],
      ...payments.map((payment) => [
        payment.receipt,
        localTime(payment.settlesAt, 3),
        `Business Payment to ${payment.accountName}`,
        "Completed",
        decimal(payment),
        payment.reference,
      ]),
    ]),
};
