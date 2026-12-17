// Like Safaricom's Daraja: B2C payments and status queries, both answered by callback.
import { PAYOUT_CURRENCY } from "@uplifta/contracts";
import { parse } from "@uplifta/money";
import { z } from "zod";
import {
  anything,
  csv,
  decimal,
  known,
  localTime,
  password,
  reference,
  units,
  wholeAmount,
  type Provider,
} from "../front.ts";
import type { Payment } from "../payments.ts";

const RAIL = "mpesa-ke";
const ROOT = "/daraja";
const credentials = { SecurityCredential: z.string().min(1), PartyA: z.string() };

const RESULTS = {
  paid: ["0", "The service request is processed successfully."],
  insufficient_float: ["1", "The balance is insufficient for the transaction."],
  account_not_found: ["2040", "Credit Party customer type (Unregistered) can't be supported."],
} as const;

const conversation = (id: string) => `AG_${id.replaceAll("-", "").slice(0, 20)}`;
/** A question has an id of its own, which is not the payment's. */
const questionAbout = (id: string) => `${id.slice(0, 23)}-q`;
const parameters = (values: Record<string, unknown>) => ({
  ResultParameters: {
    ResultParameter: Object.entries(values).map(([Key, Value]) => ({ Key, Value })),
  },
});
/** The number behind the name is left out: we did not keep it. */
const party = (payment: Payment) => `2547XXXXXXXX - ${payment.accountName}`;

export const daraja: Provider = {
  rails: [RAIL],

  routes({ app, simulator, slow, hang, door }) {
    const { knows, issue, open } = door("daraja");
    const response = { 200: anything, 400: anything, 500: anything };
    const ack = (id: string) => ({
      ConversationID: conversation(id),
      OriginatorConversationID: id,
      ResponseCode: "0",
      ResponseDescription: "Accept the service request successfully.",
    });

    app.get(
      `${ROOT}/oauth/v1/generate`,
      { config: { access: "public" }, schema: { response } },
      async (request, reply) => {
        await slow(RAIL);
        if (!knows(password(request))) {
          return reply.code(400).send({ errorCode: "400.008.01", errorMessage: "Invalid" });
        }
        return { access_token: issue(), expires_in: "3599" };
      },
    );

    app.post(
      `${ROOT}/mpesa/b2c/v3/paymentrequest`,
      {
        config: { access: "public" },
        preHandler: open,
        schema: {
          body: z.object({
            ...credentials,
            OriginatorConversationID: reference,
            InitiatorName: z.string().min(1),
            CommandID: z.enum(["BusinessPayment", "SalaryPayment", "PromotionPayment"]),
            Amount: wholeAmount,
            PartyB: z.string().regex(/^254\d{9}$/),
            QueueTimeOutURL: z.string(),
            ResultURL: z.string(),
          }),
          response,
        },
      },
      async (request, reply) => {
        await slow(RAIL);
        const { OriginatorConversationID: id, Amount, PartyB, ResultURL } = request.body;
        const { taken, answer } = await simulator.pay({
          rail: RAIL,
          reference: id,
          amount: parse(Amount, PAYOUT_CURRENCY.KE),
          number: PartyB,
          callbackUrl: ResultURL,
        });
        if (answer === "lost") return hang(reply);
        if (taken === "duplicate") {
          return reply.code(500).send({
            errorCode: "500.002.1001",
            errorMessage: "Duplicate OriginatorConversationID.",
          });
        }
        return ack(id);
      },
    );

    app.post(
      `${ROOT}/mpesa/transactionstatus/v1/query`,
      {
        config: { access: "public" },
        preHandler: open,
        schema: {
          body: z.object({
            ...credentials,
            OriginalConversationID: reference,
            CommandID: z.literal("TransactionStatusQuery"),
            ResultURL: z.string(),
          }),
          response,
        },
      },
      async (request) => {
        await slow(RAIL);
        const { OriginalConversationID: id, ResultURL } = request.body;
        await simulator.answerLater(RAIL, id, ResultURL);
        return ack(questionAbout(id));
      },
    );
  },

  compose(callback, payment) {
    const { about, reference: id } = callback;
    const tell = ([ResultCode, ResultDesc]: readonly [string, string], more: object = {}) => ({
      method: "POST" as const,
      body: {
        Result: {
          ResultType: 0,
          ResultCode: Number(ResultCode),
          ResultDesc,
          OriginatorConversationID: about === "status" ? questionAbout(id) : id,
          ConversationID: conversation(id),
          TransactionID: payment?.receipt ?? "",
          ...more,
        },
      },
    });
    if (about === "status") {
      if (payment === undefined)
        return tell(["2033", "The transaction receipt number cannot be found."]);
      const status =
        payment.ended === null ? "Authorized" : payment.ended === "paid" ? "Completed" : "Failed";
      return tell(
        RESULTS.paid,
        parameters({
          OriginatorConversationID: id,
          TransactionStatus: status,
          ReceiptNo: payment.receipt,
          Amount: Number(units(payment)),
          CreditPartyName: party(payment),
        }),
      );
    }
    const found = known(payment);
    if (found.ended === null) throw new Error("a result before the end");
    if (found.ended !== "paid") return tell(RESULTS[found.ended]);
    return tell(
      RESULTS.paid,
      parameters({
        TransactionAmount: Number(units(found)),
        TransactionReceipt: found.receipt,
        ReceiverPartyPublicName: party(found),
        TransactionCompletedDateTime: localTime(found.settlesAt, 3),
      }),
    );
  },

  statement: (payments) =>
    csv([
      [
        "Receipt No.",
        "Completion Time",
        "Details",
        "Transaction Status",
        "Withdrawn",
        "Originator Conversation ID",
      ],
      ...payments.map((payment) => [
        payment.receipt,
        localTime(payment.settlesAt, 3),
        `Business Payment to ${party(payment)}`,
        "Completed",
        decimal(payment),
        payment.reference,
      ]),
    ]),
};
