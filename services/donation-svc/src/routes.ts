// Giving, as the gateway offers it under /api (services/api-gateway/src/routes.ts).
import { createHash } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { CLIENT_NETWORK, type Access, type Principal } from "@uplifta/auth";
import { giftRestriction, moneyWire, uuidV7String } from "@uplifta/contracts";
import { compare, format, money, type CurrencyCode, type Money } from "@uplifta/money";
import { HttpProblem, principalOf, refuseAdmins, type App } from "@uplifta/service";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import {
  ITSELF,
  confirmDonation,
  createDonation,
  donationsOf,
  donorIdOf,
  findDonation,
  receiptEmailOf,
  refundDonation,
  refundTold,
  sync,
  syncDispute,
  type Actor,
  type Donation,
  type Engine,
} from "./donations.ts";
import { wholeShillings } from "./daraja.ts";
import {
  GatewayRefusal,
  GatewayUnclear,
  WebhookRefused,
  type GatewayName,
  type PaymentGateway,
} from "./gateway.ts";
import { COVERAGE_SOURCES, LedgerUnclear } from "./ledger.ts";
import { LIMITS, isLarge } from "./limits.ts";
import { cancelMonthlyGift, monthlyGiftsOf, type MonthlyGift } from "./monthly.ts";

import {
  askForRefund,
  declineRequest,
  donorMay,
  latestRequest,
  openRequests,
  type RefundRequest,
} from "./refunds.ts";
import { RiskUnclear } from "./risk.ts";

const gatewayFor = (currency: CurrencyCode): GatewayName =>
  currency === "KES" ? "daraja" : "paypal";

/** Donors, and guests, for whom the gateway speaks. */
const GIVE: Access = { users: ["donor"], services: ["api-gateway"] };
const DONORS: Access = { users: ["donor"] };
const SEE: Access = {
  users: ["donor", "finance_maker", "finance_approver", "auditor"],
  services: ["api-gateway"],
};
const REFUND: Access = { users: ["finance_approver"] };
const READ_REQUESTS: Access = { users: ["finance_maker", "finance_approver", "auditor"] };
/** The only one who learns a donor's address. */
const RECEIPTS: Access = { services: ["notify-svc"] };
const WEBHOOKS: Access = { services: ["api-gateway"] };
/** Our id for whoever signed in: so that Insights shows a donor their own gifts (ADR-0014). */
const WHO_GAVE: Access = { services: ["insights-svc"] };

const donationBody = z.object({
  donation_id: z.string(),
  status: z.enum([
    "created",
    "requires_action",
    "processing",
    "succeeded",
    "failed",
    "canceled",
    "refund_pending",
    "refunded",
    "disputed",
  ]),
  amount: moneyWire,
  schedule: z.enum(["one_off", "monthly"]),
  restriction: giftRestriction,
  gateway: z.string(),
  /** For the gateway's card fields, while the donor still has to pay. */
  gateway_order: z.string().nullable(),
  /** Why the last try did not work. */
  failure_code: z.string().nullable(),
  card: z.object({ brand: z.string(), last4: z.string() }).nullable(),
  receipt_number: z.string().nullable(),
  /** M-Pesa's own receipt number, which the donor also has by SMS. */
  mpesa_receipt: z.string().nullable(),
  monthly_gift_id: z.string().nullable(),
  created_at: z.string(),
  succeeded_at: z.string().nullable(),
});

const show = (donation: Donation) => ({
  donation_id: donation.id,
  status: donation.status,
  amount: donation.amount,
  schedule: donation.schedule,
  restriction: donation.restriction,
  gateway: donation.gateway,
  gateway_order: donation.status === "requires_action" ? donation.order : null,
  failure_code: donation.failureCode,
  card: donation.card,
  receipt_number: donation.receiptNumber,
  mpesa_receipt: donation.receipt,
  monthly_gift_id: donation.monthlyGiftId,
  created_at: donation.createdAt.toISOString(),
  succeeded_at: donation.succeededAt?.toISOString() ?? null,
});

const monthlyBody = z.object({
  monthly_gift_id: z.string(),
  status: z.enum(["active", "lapsed", "canceled"]),
  amount: moneyWire,
  restriction: giftRestriction,
  card: z.object({ brand: z.string(), last4: z.string() }).nullable(),
  started_on: z.string(),
  next_charge_on: z.string().nullable(),
});

const showMonthly = (gift: MonthlyGift) => ({
  monthly_gift_id: gift.id,
  status: gift.status,
  amount: gift.amount,
  restriction: gift.restriction,
  card: gift.card,
  started_on: gift.startedOn,
  next_charge_on: gift.nextChargeOn,
});

const requestBody = z.object({
  refund_request_id: z.string(),
  donation_id: z.string(),
  status: z.enum(["pending_admin_review", "approved", "declined"]),
  /** Why it could not simply go back. */
  cause: z.enum(["disbursed", "window_passed", "method"]),
  reallocate_to: giftRestriction.nullable(),
  decision_reason: z.string().nullable(),
  created_at: z.string(),
  decided_at: z.string().nullable(),
});

const showRequest = (request: RefundRequest) => ({
  refund_request_id: request.id,
  donation_id: request.donationId,
  status: request.status,
  cause: request.cause,
  reallocate_to: request.reallocateTo,
  decision_reason: request.decisionReason,
  created_at: request.createdAt.toISOString(),
  decided_at: request.decidedAt?.toISOString() ?? null,
});

const byId = z.object({ id: uuidV7String });

const donorIn = (principal: Principal): Actor | null =>
  principal.type === "user" ? { type: "user", id: principal.id } : null;

/**
 * A donor's gifts are theirs alone. A guest's gift can be seen by whoever
 * knows its id, which only the guest was given, and shows nothing about them.
 */
function visible(donation: Donation | undefined, principal: Principal): Donation {
  const allowed =
    donation !== undefined &&
    (donation.donorSubject === null ||
      (principal.type === "user" &&
        (donation.donorSubject === principal.id ||
          principal.roles.some((role) => role !== "donor"))));
  if (!allowed) throw new HttpProblem(404, "not_found");
  return donation;
}

/** Only the donor's own. A guest's gift can be seen by its id, but not taken back with it. */
function own(donation: Donation | undefined, principal: Principal): Donation {
  if (donation?.donorSubject !== principal.id) {
    throw new HttpProblem(404, "not_found");
  }
  return donation;
}

function checkAmount(amount: Money): void {
  const { currency } = amount;
  const limits = LIMITS[currency];
  if (limits === undefined) {
    throw new HttpProblem(422, "currency_not_supported", `No gifts in ${currency}.`);
  }
  const [min, max] = [money(limits.min, currency), money(limits.max, currency)];
  if (compare(amount, min) < 0 || compare(amount, max) > 0) {
    throw new HttpProblem(
      422,
      "amount_out_of_range",
      `A gift is between ${format(min)} and ${format(max)}.`,
    );
  }
  if (currency === "KES" && wholeShillings(amount) === undefined) {
    throw new HttpProblem(422, "whole_shillings_only", "M-Pesa takes whole shillings.");
  }
}

/** The gateway is down, or said no to something it should not have. */
async function whileGatewayAnswers<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof GatewayUnclear || error instanceof GatewayRefusal) {
      throw new HttpProblem(503, "payment_provider_unavailable", undefined);
    }
    // Only a large gift waits for risk-svc.
    if (error instanceof RiskUnclear) throw new HttpProblem(503, "try_again_later");
    if (error instanceof LedgerUnclear) throw new HttpProblem(503, "ledger_unavailable");
    throw error;
  }
}

export function registerRoutes(app: App, engine: Engine, payPalClientId: string): void {
  const { pool, gateways } = engine;
  /** Where the donor is, as the gateway saw it. Hashed at once, and only the hash is used. */
  const networkIn = (headers: IncomingHttpHeaders): string | null => {
    const network = headers[CLIENT_NETWORK];
    return typeof network === "string" ? engine.fingerprints.index(`network:${network}`) : null;
  };

  // What the website may offer, so that it has no rules of its own.
  app.get(
    "/giving-options",
    {
      config: { access: GIVE },
      schema: {
        response: {
          200: z.object({
            currencies: z.array(
              z.object({
                currency: z.string(),
                min_minor: z.string(),
                max_minor: z.string(),
                /** From this amount on a gift needs the donor's name. */
                name_from_minor: z.string(),
                method: z.enum(["card", "mpesa"]),
                monthly: z.boolean(),
              }),
            ),
            paypal_client_id: z.string(),
          }),
        },
      },
    },
    () => ({
      currencies: (Object.keys(LIMITS) as CurrencyCode[]).flatMap((currency) => {
        const limits = LIMITS[currency];
        if (limits === undefined) return [];
        const gateway = gateways[gatewayFor(currency)];
        return [
          {
            currency,
            min_minor: limits.min.toString(),
            max_minor: limits.max.toString(),
            name_from_minor: limits.large.toString(),
            method: gateway.name === "daraja" ? ("mpesa" as const) : ("card" as const),
            monthly: gateway.can.monthly,
          },
        ];
      }),
      paypal_client_id: payPalClientId,
    }),
  );

  app.post(
    "/donations",
    {
      config: { access: GIVE },
      schema: {
        headers: z.object({ "idempotency-key": z.string().min(16).max(128) }),
        body: z.strictObject({
          amount: moneyWire,
          schedule: z.enum(["one_off", "monthly"]).default("one_off"),
          restriction: giftRestriction.default({ kind: "unrestricted" }),
          /** For the receipt. It is never shown again, also not to the donor. */
          receipt_email: z.email().max(254).optional(),
          /** Large gifts only: looked up in the sanctions list, and not kept. */
          donor_name: z.string().trim().min(2).max(200).regex(/\p{L}/u).optional(),
        }),
        response: { 201: donationBody },
      },
    },
    async (request, reply) => {
      const donor = donorIn(principalOf(request));
      const { amount, schedule, restriction, receipt_email, donor_name } = request.body;
      checkAmount(amount);
      if (isLarge(amount) && donor_name === undefined) {
        throw new HttpProblem(422, "donor_name_required", "We need a name for a gift this large.");
      }
      const gateway = gatewayFor(amount.currency);
      if (schedule === "monthly" && !gateways[gateway].can.monthly) {
        throw new HttpProblem(
          422,
          "monthly_not_supported",
          "M-Pesa asks for the PIN each time, so it cannot give monthly.",
        );
      }
      if (schedule === "monthly" && donor === null) {
        throw new HttpProblem(
          403,
          "sign_in_required",
          "Sign in to give monthly, so that you can stop it again.",
        );
      }
      const hash = (...parts: string[]) =>
        createHash("sha256").update(JSON.stringify(parts)).digest("hex");
      const donation = await whileGatewayAnswers(
        createDonation(engine, {
          donor,
          amount,
          schedule,
          restriction,
          gateway,
          receiptEmail: receipt_email ?? null,
          donorName: donor_name ?? null,
          network: networkIn(request.headers),
          requestKey: hash(donor?.id ?? "", request.headers["idempotency-key"]),
          requestHash: hash(
            amount.amount.toString(),
            amount.currency,
            schedule,
            restriction.kind,
            restriction.kind === "country" ? restriction.country : "",
            restriction.kind === "programme" ? restriction.programme_id : "",
            receipt_email === undefined ? "" : engine.sealer.index(receipt_email),
            donor_name === undefined ? "" : engine.sealer.index(donor_name),
          ),
        }),
      );
      return reply.code(201).send(show(donation));
    },
  );

  // The donor has entered a card in PayPal's own fields, or gives the phone
  // that M-Pesa shall ask.
  app.post(
    "/donations/:id/confirm",
    {
      config: { access: GIVE },
      schema: {
        params: byId,
        body: z.strictObject({ phone: z.string().max(20).optional() }).nullish(),
        response: { 200: donationBody },
      },
    },
    async (request) => {
      const principal = principalOf(request);
      const donation = visible(await findDonation(pool, "id", request.params.id), principal);
      return show(
        await confirmDonation(engine, donation, donorIn(principal) ?? ITSELF, {
          phone: request.body?.phone,
          network: networkIn(request.headers),
        }),
      );
    },
  );

  app.get(
    "/donors/:subject",
    {
      config: { access: WHO_GAVE },
      schema: {
        params: z.object({ subject: z.string().min(1).max(200) }),
        response: { 200: z.object({ donor_id: z.string().nullable() }) },
      },
    },
    async (request) => ({ donor_id: await donorIdOf(pool, request.params.subject) }),
  );

  app.get(
    "/donations/:id",
    { config: { access: SEE }, schema: { params: byId, response: { 200: donationBody } } },
    async (request) =>
      show(visible(await findDonation(pool, "id", request.params.id), principalOf(request))),
  );

  app.get(
    "/donations/:id/receipt",
    {
      config: { access: RECEIPTS },
      schema: {
        params: byId,
        response: { 200: z.object({ donation: donationBody, email: z.string().nullable() }) },
      },
    },
    async (request) => {
      const donation = await findDonation(pool, "id", request.params.id);
      if (donation === undefined) throw new HttpProblem(404, "not_found");
      return { donation: show(donation), email: await receiptEmailOf(engine, donation.id) };
    },
  );

  app.get(
    "/donations",
    {
      config: { access: DONORS },
      schema: { response: { 200: z.object({ donations: z.array(donationBody) }) } },
    },
    async (request) => ({
      donations: (await donationsOf(pool, principalOf(request).id)).map(show),
    }),
  );

  app.post(
    "/donations/:id/refund",
    {
      config: { access: REFUND },
      schema: {
        params: byId,
        body: z
          .strictObject({
            reason: z.string().trim().min(5).max(500),
            /** Pay back what beneficiaries already have, which cannot be recalled. */
            override_disbursed: z.boolean().default(false),
            coverage_source: z.enum(COVERAGE_SOURCES).optional(),
          })
          .refine(
            (body) => body.override_disbursed === (body.coverage_source !== undefined),
            "override_disbursed and coverage_source go together",
          ),
        response: { 200: donationBody },
      },
    },
    async (request) => {
      refuseAdmins(principalOf(request));
      const actor = { type: "user", id: principalOf(request).id } as const;
      return show(
        await whileGatewayAnswers(
          refundDonation(engine, request.params.id, {
            reason: request.body.reason,
            actor,
            coverage: request.body.coverage_source,
          }),
        ),
      );
    },
  );

  // What the donor can expect before they ask.
  app.get(
    "/donations/:id/refund-request",
    {
      config: { access: DONORS },
      schema: {
        params: byId,
        response: {
          200: z.object({
            refund: z.enum(["now", "review", "no"]),
            cause: requestBody.shape.cause.nullable(),
            /** Until when it goes back at once, while no programme has it. */
            until: z.string().nullable(),
            request: requestBody.nullable(),
          }),
        },
      },
    },
    async (request) => {
      const donation = own(await findDonation(pool, "id", request.params.id), principalOf(request));
      const answer = await whileGatewayAnswers(donorMay(engine, donation));
      const latest = await latestRequest(pool, donation.id);
      return {
        refund: answer.refund,
        cause: answer.refund === "review" ? answer.cause : null,
        until: answer.refund === "now" ? (answer.until?.toISOString() ?? null) : null,
        request: latest === undefined ? null : showRequest(latest),
      };
    },
  );

  app.post(
    "/donations/:id/refund-request",
    {
      config: { access: DONORS },
      schema: {
        params: byId,
        body: z
          .strictObject({
            /** Rather than a refund: where else the money may help. */
            reallocate_to: giftRestriction.optional(),
          })
          .nullish(),
        response: {
          200: z.object({ donation: donationBody, request: requestBody.nullable() }),
        },
      },
    },
    async (request) => {
      const principal = principalOf(request);
      const { id } = own(await findDonation(pool, "id", request.params.id), principal);
      const asked = await whileGatewayAnswers(
        askForRefund(
          engine,
          id,
          { type: "user", id: principal.id },
          request.body?.reallocate_to ?? null,
        ),
      );
      return {
        donation: show(own(await findDonation(pool, "id", id), principal)),
        request: asked === undefined ? null : showRequest(asked),
      };
    },
  );

  app.get(
    "/refund-requests",
    {
      config: { access: READ_REQUESTS },
      schema: { response: { 200: z.object({ refund_requests: z.array(requestBody) }) } },
    },
    async () => ({ refund_requests: (await openRequests(pool)).map(showRequest) }),
  );

  // Approving one is refunding its gift: POST /donations/:id/refund.
  app.post(
    "/refund-requests/:id/decline",
    {
      config: { access: REFUND },
      schema: {
        params: byId,
        body: z.strictObject({ reason: z.string().trim().min(5).max(500) }),
        response: { 200: requestBody },
      },
    },
    async (request) => {
      refuseAdmins(principalOf(request));
      const actor = { type: "user", id: principalOf(request).id } as const;
      return showRequest(
        await declineRequest(engine, request.params.id, request.body.reason, actor),
      );
    },
  );

  app.get(
    "/monthly-gifts",
    {
      config: { access: DONORS },
      schema: { response: { 200: z.object({ monthly_gifts: z.array(monthlyBody) }) } },
    },
    async (request) => ({
      monthly_gifts: (await monthlyGiftsOf(pool, principalOf(request).id)).map(showMonthly),
    }),
  );

  app.post(
    "/monthly-gifts/:id/cancel",
    { config: { access: DONORS }, schema: { params: byId, response: { 200: monthlyBody } } },
    async (request) => {
      const donor = { type: "user", id: principalOf(request).id } as const;
      const gift = await cancelMonthlyGift(pool, request.params.id, donor);
      if (gift === undefined) throw new HttpProblem(404, "not_found");
      return showMonthly(gift);
    },
  );

  // In a scope of its own: the signature covers the exact bytes, so this
  // route must get them unparsed.
  void app.register((scope, _options, done) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, parsed) => {
      parsed(null, body);
    });
    const receive = async (request: FastifyRequest, gateway: PaymentGateway) => {
      const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      const params = request.params as Record<string, string>;
      let notice;
      try {
        notice = await whileGatewayAnswers(
          gateway.parseWebhook({ headers: request.headers, params, body }),
        );
      } catch (error) {
        if (!(error instanceof WebhookRefused)) throw error;
        request.log.warn({ why: error.message }, "webhook refused");
        throw new HttpProblem(400, "webhook_refused");
      }
      if (notice?.about === "dispute") {
        await whileGatewayAnswers(syncDispute(engine, gateway, notice.reference));
      } else if (notice?.about === "refund") {
        await refundTold(engine, gateway, notice.refundId, notice.refund, notice.code);
      } else if (notice !== undefined) {
        const donation = await findDonation(pool, "id", notice.donationId);
        if (donation?.gateway === gateway.name) {
          await whileGatewayAnswers(sync(engine, donation.id, notice.told));
        }
      }
    };
    // After an error PayPal sends it again, for three days.
    scope.post(
      "/webhooks/paypal",
      { config: { access: WEBHOOKS }, schema: { response: { 204: z.null() } } },
      async (request, reply) => {
        await receive(request, gateways.paypal);
        return reply.code(204).send(null);
      },
    );
    // Do not count on Safaricom for that: the status query finds what is lost.
    scope.post(
      "/webhooks/daraja/:id/:secret",
      {
        config: { access: WEBHOOKS },
        schema: {
          params: z.object({ id: z.string(), secret: z.string() }),
          response: { 200: z.object({ ResultCode: z.literal(0), ResultDesc: z.string() }) },
        },
      },
      async (request) => {
        await receive(request, gateways.daraja);
        return { ResultCode: 0 as const, ResultDesc: "Accepted" };
      },
    );
    done();
  });
}
