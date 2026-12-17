import { randomUUID } from "node:crypto";
import { createTestAuth } from "@uplifta/auth/testing";
import { donationEvents, type EventOf } from "@uplifta/contracts";
import { createPool, migrate } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { createSealer } from "@uplifta/service";
import { createTestDatabase } from "@uplifta/test-utils";
import { buildApp } from "../src/app.ts";
import { daraja } from "../src/daraja.ts";
import type { PaymentGateway } from "../src/gateway.ts";
import {
  LedgerRefusal,
  LedgerUnclear,
  type Disbursement,
  type HoldRequest,
} from "../src/ledger.ts";
import { runDue } from "../src/jobs.ts";
import { payPal } from "../src/paypal.ts";
import { RiskUnclear, type RiskOutcome, type RiskQuestion } from "../src/risk.ts";
import { migrationSets } from "../src/server.ts";

export interface DonationBody {
  donation_id: string;
  status: string;
  gateway_order: string | null;
  failure_code: string | null;
  receipt_number: string | null;
  mpesa_receipt: string | null;
  monthly_gift_id: string | null;
  card: { brand: string; last4: string } | null;
  code?: string;
}

/** The ledger's answers, as a test sets them. The real one: ledger-svc/test/refunds.test.ts. */
function standInLedger() {
  const places = new Map<string, Disbursement>();
  const holds = new Map<string, HoldRequest>();
  return {
    /** Where payouts have come with a gift. */
    places,
    /** By refund id. */
    holds,
    down: false,
    reserve: 0n,
    disbursementOf(donationId: string) {
      if (this.down) return Promise.reject(new LedgerUnclear("down"));
      return Promise.resolve(places.get(donationId) ?? null);
    },
    holdRefund(hold: HoldRequest) {
      if (this.down) return Promise.reject(new LedgerUnclear("down"));
      if (holds.has(hold.refundId)) return Promise.resolve();
      const place = places.get(hold.donationId) ?? null;
      if (place === "pending" || place === "disbursed") {
        if (hold.coverage === null) return Promise.reject(new LedgerRefusal("gift_disbursed"));
        if (this.reserve < hold.amount.amount) {
          return Promise.reject(new LedgerRefusal("insufficient_funds"));
        }
      }
      holds.set(hold.refundId, hold);
      return Promise.resolve();
    },
  };
}

/** risk-svc's answers, as a test sets them. The real rules: risk-svc/test. */
function standInRisk() {
  return {
    asked: [] as RiskQuestion[],
    down: false,
    decide: (() => "allow") as (question: RiskQuestion) => RiskOutcome,
    screen(question: RiskQuestion) {
      if (this.down) return Promise.reject(new RiskUnclear("down"));
      this.asked.push(question);
      return Promise.resolve(this.decide(question));
    },
  };
}

/** For tests that do not use it: nobody answers there. */
const unused = { baseUrl: "http://127.0.0.1:1" };

export async function startDonations(
  pgUrl: string,
  used: { paypal?: PaymentGateway; daraja?: PaymentGateway },
) {
  const gateways = {
    paypal: payPal({ clientId: "id", clientSecret: "x", webhookId: undefined, ...unused }),
    daraja: daraja({
      consumerKey: "key",
      consumerSecret: "x",
      shortcode: "174379",
      passkey: "p",
      callbackBaseUrl: undefined,
      initiator: undefined,
      ...unused,
    }),
    ...used,
  };
  const url = await createTestDatabase(pgUrl, "donation_svc");
  await migrate({ url, sets: migrationSets });
  const pool = createPool({ url, applicationName: "donation-test", max: 20 });
  const auth = await createTestAuth();
  const lines: string[] = [];
  const logger = createLogger({
    service: "donation-svc",
    destination: { write: (line: string) => lines.push(line) },
  });
  const ledger = standInLedger();
  const sealer = createSealer("k".repeat(32), "receipt-email");
  const risk = standInRisk();
  const fingerprints = createSealer("k".repeat(32), "fingerprint");
  const engine = {
    pool,
    gateways,
    logger,
    ledger,
    sealer,
    risk,
    fingerprints,
    refundWindowHours: 48,
  };
  const app = buildApp({
    ...engine,
    version: "test",
    payPalClientId: "client-id",
    authenticate: auth.authenticatorOf("donation-svc"),
  });

  /** As the gateway passes calls on: for a user, or for itself when a guest calls. */
  const call = async (
    who: { id: string; roles: string[] } | "guest",
    method: "GET" | "POST",
    path: string,
    body?: object,
    headers: Record<string, string> = {},
  ) => {
    const token =
      who === "guest"
        ? await auth.serviceToken("api-gateway", "donation-svc")
        : await auth.userContext({ id: who.id, roles: who.roles as never }, "donation-svc");
    const response = await app.inject({
      method,
      url: path,
      headers: { authorization: `Bearer ${token}`, ...headers },
      ...(body === undefined ? {} : { payload: body }),
    });
    return { status: response.statusCode, body: response.json<DonationBody>() };
  };
  const give = (
    who: Parameters<typeof call>[0],
    gift: object = {},
    key: string = randomUUID(),
    headers: Record<string, string> = {},
  ) =>
    call(
      who,
      "POST",
      "/donations",
      { amount: { amount_minor: "1200", currency: "GBP" }, ...gift },
      { "idempotency-key": key, ...headers },
    );
  const deliver = async (webhook: {
    headers: Record<string, string>;
    body: string;
    url?: string;
  }) =>
    (
      await app.inject({
        method: "POST",
        url: webhook.url ?? "/webhooks/paypal",
        headers: {
          ...webhook.headers,
          authorization: `Bearer ${await auth.serviceToken("api-gateway", "donation-svc")}`,
        },
        payload: webhook.body,
      })
    ).statusCode;
  /** Lets time pass: everything waiting is due now. */
  const later = async () => {
    for (const table of ["donations", "refunds", "screenings"]) {
      await pool.query(
        `UPDATE ${table} SET check_after = now() - interval '1 s' WHERE check_after IS NOT NULL`,
      );
    }
    await runDue(engine);
  };
  /** The donation events sent about one gift, oldest first. */
  const eventsOf = async (donationId: string) => {
    const { rows } = await pool.query<{ payload: unknown }>(
      "SELECT payload FROM outbox WHERE topic = 'donation.events' AND message_key = $1 ORDER BY 1",
      [donationId],
    );
    return rows
      .map(({ payload }) => donationEvents.parse(payload))
      .sort((a, b) => a.aggregate_version - b.aggregate_version) as EventOf<
      (typeof donationEvents)["definitions"][number]
    >[];
  };
  return {
    app,
    auth,
    pool,
    engine,
    ledger,
    risk,
    lines,
    call,
    give,
    deliver,
    later,
    eventsOf,
    see: async (donationId: string, who: Parameters<typeof call>[0] = "guest") =>
      (await call(who, "GET", `/donations/${donationId}`)).body,
    confirm: (
      donationId: string,
      who: Parameters<typeof call>[0] = "guest",
      headers: Record<string, string> = {},
    ) => call(who, "POST", `/donations/${donationId}/confirm`, undefined, headers),
    close: async () => {
      await app.close();
      await pool.end();
    },
  };
}
export type TestDonations = Awaited<ReturnType<typeof startDonations>>;
