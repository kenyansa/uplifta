// Every rail, connected to our own simulator (services/rail-simulator).
import { createHmac } from "node:crypto";
import { RAILS, type Rail } from "@uplifta/contracts";
import { airtel, airtelCallbackAddress, type AirtelRail } from "./airtel.ts";
import { callbackBook } from "./callbacks.ts";
import { daraja } from "./daraja.ts";
import { railHttp } from "./http.ts";
import { mtn } from "./mtn.ts";
import { SIMPLE_RAILS, simple, type SimpleRail } from "./simple.ts";
import type { PayoutRail } from "./types.ts";
import { vodacom } from "./vodacom.ts";

export interface SimulatedRailsOptions {
  /** The simulator: `http://127.0.0.1:4011`. */
  baseUrl: string;
  /** RAIL_SIMULATOR_SECRET: the simulator knows the same one. */
  secret: string;
  /** Where the simulator calls us back. */
  callbackBaseUrl: string;
  timeoutMs?: number;
}

/** What signs us in at one of the simulated providers. Both sides work it out. */
export function simulatorCredential(secret: string, provider: string): string {
  if (secret.length < 32) throw new Error("RAIL_SIMULATOR_SECRET is too short");
  return createHmac("sha256", secret).update(`uplifta simulated ${provider}`).digest("hex");
}

const isSimple = (rail: Rail): rail is SimpleRail =>
  (SIMPLE_RAILS as readonly Rail[]).includes(rail);

/** Airtel learns our address in its portal; the simulator, here. */
export const simulatedAirtelCallback = (rail: AirtelRail, baseUrl: string, secret: string) =>
  airtelCallbackAddress(callbackBook(rail, baseUrl, secret));

export function simulatedRail(rail: Rail, options: SimulatedRailsOptions): PayoutRail {
  const { baseUrl, secret, callbackBaseUrl, timeoutMs } = options;
  const http = (provider: string) =>
    railHttp({
      baseUrl: `${baseUrl}/${provider}`,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
  const callbacks = callbackBook(rail, callbackBaseUrl, secret);
  const credential = (provider: string) => simulatorCredential(secret, provider);
  if (isSimple(rail)) {
    return simple({ rail, http: http("simple"), callbacks, apiKey: credential(rail) });
  }
  switch (rail) {
    case "mpesa-ke":
      return daraja({
        http: http("daraja"),
        callbacks,
        consumerKey: "uplifta",
        consumerSecret: credential("daraja"),
        shortcode: "600000",
        initiatorName: "uplifta",
        securityCredential: "simulated",
      });
    case "mtn-ug":
      return mtn({
        http: http("mtn"),
        callbacks,
        apiUser: "uplifta",
        apiKey: credential("mtn"),
        subscriptionKey: "simulated",
        targetEnvironment: "sandbox",
      });
    case "mpesa-tz":
      return vodacom({
        http: http("vodacom"),
        callbacks,
        apiKey: credential("vodacom"),
        serviceProviderCode: "000000",
      });
    case "airtel-ke":
    case "airtel-ug":
    case "airtel-tz":
    case "airtel-mw":
      return airtel({
        rail,
        http: http("airtel"),
        callbacks,
        clientId: "uplifta",
        clientSecret: credential("airtel"),
        pin: "simulated",
      });
  }
}

export const simulatedRails = (options: SimulatedRailsOptions): ReadonlyMap<Rail, PayoutRail> =>
  new Map((Object.keys(RAILS) as Rail[]).map((rail) => [rail, simulatedRail(rail, options)]));
