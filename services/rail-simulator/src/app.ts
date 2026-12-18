import type { Authenticate } from "@uplifta/auth";
import { RAILS, payoutCountry, type PayoutCountry, type Rail } from "@uplifta/contracts";
import type { Pool } from "@uplifta/db";
import type { Logger } from "@uplifta/logger";
import { createApp, principalOf, type App } from "@uplifta/service";
import { z } from "zod";
import { createFront, type Provider } from "./front.ts";
import { createSimulator, type Simulator } from "./payments.ts";
import { findPerson, keepPerson, simSwappedAt } from "./people.ts";
import { airtel, type AirtelRail } from "./providers/airtel.ts";
import { daraja } from "./providers/daraja.ts";
import { mtn } from "./providers/mtn.ts";
import { simple } from "./providers/simple.ts";
import { vodacom } from "./providers/vodacom.ts";
import { ALL_RAILS, allSettings, changeSettings, settingsWire } from "./settings.ts";

export interface Dependencies {
  version: string;
  logger: Logger;
  pool: Pool;
  authenticate: Authenticate;
  /** RAIL_SIMULATOR_SECRET. */
  secret: string;
  /** The only place callbacks go to: `http://127.0.0.1:4004`. */
  callbackOrigin: string;
  /** Airtel's callback addresses, which its real portal would hold. */
  airtelCallback: (rail: AirtelRail) => string;
  happens?: (percent: number) => boolean;
  hangMs?: number;
}

const HOUR_MS = 3_600_000;
const UTC_OFFSET_HOURS: Record<PayoutCountry, number> = { KE: 3, UG: 3, TZ: 3, MW: 2, BW: 2 };

/** A day by the clocks of the rail's country. */
function localDay(day: string, rail: Rail): [from: Date, to: Date] {
  const start = Date.parse(`${day}T00:00:00Z`) - UTC_OFFSET_HOURS[RAILS[rail].country] * HOUR_MS;
  return [new Date(start), new Date(start + 24 * HOUR_MS)];
}

export function buildApp(options: Dependencies): { app: App; simulator: Simulator } {
  const { version, logger, pool, authenticate, secret, callbackOrigin, hangMs, happens } = options;
  const app = createApp({
    service: "rail-simulator",
    version,
    logger,
    authenticate,
    checks: { postgres: () => pool.query("SELECT 1") },
  });

  const providers: readonly Provider[] = [
    daraja,
    mtn,
    airtel(options.airtelCallback),
    vodacom,
    simple,
  ];
  const providerOf = (rail: Rail) => {
    const found = providers.find(({ rails }) => rails.includes(rail));
    if (found === undefined) throw new Error(`nobody simulates ${rail}`);
    return found;
  };
  const simulator = createSimulator({
    pool,
    logger,
    callbackOrigin,
    compose: (callback, payment) => providerOf(callback.rail).compose(callback, payment),
    ...(happens === undefined ? {} : { happens }),
  });
  const front = createFront(app, simulator, {
    secret,
    ...(hangMs === undefined ? {} : { hangMs }),
  });
  for (const provider of providers) provider.routes(front);

  const rail = z.enum(ALL_RAILS);
  const railSettings = z.object({ rail, settings: settingsWire });

  app.get(
    "/settings",
    {
      config: { access: { users: ["admin"] } },
      schema: { response: { 200: z.object({ rails: z.array(railSettings) }) } },
    },
    async () => ({ rails: await allSettings(pool) }),
  );

  app.put(
    "/settings/:rail",
    {
      config: { access: { users: ["admin"] } },
      schema: { params: z.object({ rail }), body: settingsWire, response: { 200: railSettings } },
    },
    async (request) => {
      const { id } = principalOf(request);
      await changeSettings(pool, request.params.rail, request.body, { type: "user", id });
      return { rail: request.params.rail, settings: request.body };
    },
  );

  app.get(
    "/statements/:rail/:day",
    {
      config: { access: { services: ["recon-svc"] } },
      schema: {
        params: z.object({ rail, day: z.iso.date() }),
        response: { 200: z.string() },
      },
    },
    async (request, reply) => {
      const { rail: of, day } = request.params;
      const payments = await simulator.paidBetween(of, ...localDay(day, of));
      return reply.type("text/csv; charset=utf-8").send(providerOf(of).statement(payments, of));
    },
  );

  const nationalId = z.string().min(5).max(40);
  const fullName = z.string().trim().min(2).max(200);
  // The seed adds the demo's people as registry-svc; an admin can add more.
  app.post(
    "/people",
    {
      config: { access: { users: ["admin"], services: ["registry-svc"] } },
      schema: {
        body: z.strictObject({
          country: payoutCountry,
          national_id: nationalId,
          full_name: fullName,
          date_of_birth: z.iso.date(),
          /** Phones and accounts (`BANK01 0100123456`) in their name, or in the one given. */
          numbers: z
            .array(
              z.strictObject({
                number: z.string().min(5).max(50),
                name: fullName.optional(),
                /** As if its carrier had given it another SIM card then. */
                sim_swapped_at: z.iso.datetime().optional(),
              }),
            )
            .max(10)
            .default([]),
        }),
        response: { 200: z.object({ kept: z.literal(true) }) },
      },
    },
    async ({ body }) => {
      await keepPerson(
        pool,
        {
          country: body.country,
          nationalId: body.national_id,
          fullName: body.full_name,
          dateOfBirth: body.date_of_birth,
        },
        body.numbers.map(({ number, name = body.full_name, sim_swapped_at }) => ({
          number,
          name,
          simSwappedAt: sim_swapped_at,
        })),
      );
      return { kept: true as const };
    },
  );

  // A POST, because addresses end up in logs and a body does not.
  app.post(
    "/id-registries/:country/lookups",
    {
      config: { access: { services: ["registry-svc"] } },
      schema: {
        params: z.object({ country: payoutCountry }),
        body: z.strictObject({ national_id: nationalId }),
        response: {
          200: z.object({
            /** Null: nobody has that number. */
            person: z.object({ full_name: z.string(), date_of_birth: z.string() }).nullable(),
          }),
        },
      },
    },
    async ({ params, body }) => {
      const found = await findPerson(pool, params.country, body.national_id);
      return {
        person:
          found === undefined
            ? null
            : { full_name: found.fullName, date_of_birth: found.dateOfBirth },
      };
    },
  );

  // The mock of what carriers sell as a SIM-swap check (§9.4).
  app.post(
    "/sim-swaps/lookups",
    {
      config: { access: { services: ["registry-svc"] } },
      schema: {
        body: z.strictObject({ phone: z.string().regex(/^\+\d{11,12}$/) }),
        response: { 200: z.object({ swapped_at: z.string().nullable() }) },
      },
    },
    async ({ body }) => ({
      swapped_at: (await simSwappedAt(pool, body.phone))?.toISOString() ?? null,
    }),
  );

  return { app, simulator };
}
