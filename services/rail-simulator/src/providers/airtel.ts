// Like Airtel Africa's disbursements, which serve four countries with one API.
import { PAYOUT_CURRENCY, type Rail } from "@uplifta/contracts";
import { parse } from "@uplifta/money";
import { z } from "zod";
import {
  anything,
  csv,
  ended,
  known,
  localTime,
  reference,
  units,
  wholeAmount,
  type Provider,
} from "../front.ts";
import type { Payment } from "../payments.ts";

const RAILS_HERE = ["airtel-ke", "airtel-ug", "airtel-tz", "airtel-mw"] as const;
export type AirtelRail = (typeof RAILS_HERE)[number];
const BY_COUNTRY = { KE: "airtel-ke", UG: "airtel-ug", TZ: "airtel-tz", MW: "airtel-mw" } as const;
const ROOT = "/airtel";

const CODES = {
  paid: "DP00900001001",
  working: "DP00900001006",
  insufficient_float: "DP00900001007",
  account_not_found: "DP00900001012",
  not_found: "DP00900001015",
  duplicate: "DP00900001017",
  no_such_user: "DP02200000000",
} as const;
const status = (code: string, success = true) => ({
  status: { response_code: code, code: "200", success, message: success ? "Success." : "Failed." },
});
const STATUS = { paid: "TS", insufficient_float: "TF", account_not_found: "TF" } as const;
const statusOf = (end: Payment["ended"]) => (end === null ? "TIP" : STATUS[end]);

/** `callbackOf`: the address set for each rail in the provider's portal. */
export const airtel = (callbackOf: (rail: AirtelRail) => string): Provider => ({
  rails: RAILS_HERE,

  routes({ app, simulator, slow, hang, door }) {
    const { knows, issue, open } = door("airtel");
    const response = { 200: anything, 401: anything };
    const place = z.looseObject({
      "x-country": z.enum(["KE", "UG", "TZ", "MW"]),
      "x-currency": z.string(),
    });

    app.post(
      `${ROOT}/auth/oauth2/token`,
      {
        config: { access: "public" },
        schema: {
          body: z.object({
            client_id: z.string(),
            client_secret: z.string(),
            grant_type: z.literal("client_credentials"),
          }),
          response,
        },
      },
      async (request, reply) => {
        if (!knows(request.body.client_secret)) {
          return reply.code(401).send({ error: "invalid_client" });
        }
        await slow("airtel-ke");
        return { access_token: issue(), expires_in: "180", token_type: "bearer" };
      },
    );

    app.post(
      `${ROOT}/standard/v3/disbursements`,
      {
        config: { access: "public" },
        preHandler: open,
        schema: {
          headers: place,
          body: z.object({
            // Without the country code, as Airtel wants it.
            payee: z.object({ msisdn: z.string().regex(/^\d{9}$/) }),
            reference: z.string(),
            pin: z.string().min(1),
            transaction: z.object({ amount: wholeAmount, id: reference, type: z.literal("B2C") }),
          }),
          response,
        },
      },
      async (request, reply) => {
        const country = request.headers["x-country"];
        const rail = BY_COUNTRY[country];
        await slow(rail);
        const { payee, transaction } = request.body;
        const { taken, answer } = await simulator.pay({
          rail,
          reference: transaction.id,
          amount: parse(transaction.amount, PAYOUT_CURRENCY[country]),
          number: payee.msisdn,
          callbackUrl: callbackOf(rail),
          reportsProgress: true,
        });
        if (answer === "lost") return hang(reply);
        if (taken === "duplicate") return status(CODES.duplicate, false);
        return {
          data: { transaction: { id: transaction.id, status: "TIP" } },
          ...status(CODES.working),
        };
      },
    );

    app.get(
      `${ROOT}/standard/v3/disbursements/:id`,
      {
        config: { access: "public" },
        preHandler: open,
        schema: { params: z.object({ id: reference }), headers: place, response },
      },
      async (request) => {
        const rail = BY_COUNTRY[request.headers["x-country"]];
        await slow(rail);
        const payment = await simulator.find(rail, request.params.id);
        if (payment === undefined) return status(CODES.not_found, false);
        return {
          data: {
            transaction: {
              id: payment.reference,
              status: statusOf(payment.ended),
              ...(payment.ended === "paid"
                ? { airtel_money_id: payment.receipt, amount: units(payment) }
                : {}),
            },
          },
          ...status(CODES[payment.ended ?? "working"]),
        };
      },
    );

    app.get(
      `${ROOT}/standard/v1/users/:msisdn`,
      {
        config: { access: "public" },
        preHandler: open,
        schema: {
          params: z.object({ msisdn: z.string().regex(/^\d{9}$/) }),
          headers: place,
          response,
        },
      },
      async (request) => {
        const rail = BY_COUNTRY[request.headers["x-country"]];
        await slow(rail);
        const settings = await simulator.settings(rail);
        if (simulator.happens(settings.unknown_accounts)) return status(CODES.no_such_user, false);
        const name = await simulator.nameOf(
          request.params.msisdn,
          simulator.happens(settings.wrong_names),
        );
        const [first_name, ...others] = name.split(" ");
        const last_name = others.join(" ");
        return { data: { first_name, last_name }, ...status(CODES.paid) };
      },
    );
  },

  compose(callback, payment) {
    const found = known(payment);
    const end = ended(callback, found);
    return {
      method: "POST",
      body: {
        transaction: {
          id: found.reference,
          message: "Cash transfer",
          status_code: statusOf(end),
          ...(end === "paid" ? { airtel_money_id: found.receipt } : {}),
        },
      },
    };
  },

  statement: (payments, rail: Rail) =>
    csv([
      [
        "Transaction ID",
        "External Reference",
        "Transaction Date",
        "Receiver Name",
        "Transaction Amount",
        "Transaction Status",
      ],
      ...payments.map((payment) => [
        payment.receipt,
        payment.reference,
        localTime(payment.settlesAt, rail === "airtel-mw" ? 2 : 3),
        payment.accountName,
        units(payment),
        "Transaction Success",
      ]),
    ]),
});
