// Admin as staff get it: the built pages with their security policy, in front
// of the real gateway and services, with the demo's programmes and people.
// Only the sign-in server is a stand-in, and the rails are our simulator.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SERVICE_NAMES, type ServiceName } from "@uplifta/auth";
import { ALL_TOPICS } from "@uplifta/contracts";
import { createPool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { money } from "@uplifta/money";
import {
  createTopics,
  freePort,
  startMailpit,
  startRabbitMq,
  startRedpanda,
  startServices,
  startVault,
  type Services,
} from "@uplifta/test-utils";
import { build, preview } from "vite";
import { secureKafka, secureRabbit } from "../../../scripts/lib/broker-access.ts";
import { openVault, provisionVault } from "../../../scripts/lib/vault.ts";
import { seedFloats } from "../../../services/ledger-svc/seed/floats.ts";
import { programmeFund } from "../../../services/ledger-svc/src/chart.ts";
import { post } from "../../../services/ledger-svc/src/posting.ts";
import { DEMO } from "../../../services/registry-svc/seed/people.ts";
import { seedRegistry } from "../../../services/registry-svc/seed/seed.ts";
import { httpLedger } from "../../../services/registry-svc/src/ledger.ts";
import { httpVault } from "../../../services/registry-svc/src/vault.ts";
import { headersFor } from "../csp.ts";
import { startSignInServer, type SignInServer } from "./sign-in-server.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

const everywhere = { countries: ["*"], programmes: ["*"] };
export const USERS = {
  maker: { id: "0a000000-0000-4000-8000-00000000000a", roles: ["finance_maker"], ...everywhere },
  approver: {
    id: "0b000000-0000-4000-8000-00000000000b",
    roles: ["finance_approver"],
    ...everywhere,
  },
  second: {
    id: "0c000000-0000-4000-8000-00000000000c",
    roles: ["finance_approver"],
    ...everywhere,
  },
  /** May prepare and approve, but never the same batch. */
  both: {
    id: "0d000000-0000-4000-8000-00000000000d",
    roles: ["finance_maker", "finance_approver"],
    ...everywhere,
  },
  manager: {
    id: "0e000000-0000-4000-8000-00000000000e",
    roles: ["programme_manager"],
    countries: ["KE"],
    programmes: ["*"],
  },
  officer: {
    id: "0f000000-0000-4000-8000-00000000000f",
    roles: ["field_officer"],
    countries: ["KE"],
    programmes: ["*"],
  },
  verifier: {
    id: "1c000000-0000-4000-8000-00000000001c",
    roles: ["verifier"],
    countries: ["KE"],
    programmes: ["*"],
  },
  risk: {
    id: "1d000000-0000-4000-8000-00000000001d",
    roles: ["risk_analyst"],
    countries: ["KE"],
    programmes: ["*"],
  },
  auditor: { id: "1a000000-0000-4000-8000-00000000001a", roles: ["auditor"], ...everywhere },
  integrity: {
    id: "1e000000-0000-4000-8000-00000000001e",
    roles: ["integrity_officer"],
    ...everywhere,
  },
  admin: { id: "1b000000-0000-4000-8000-00000000001b", roles: ["admin"], ...everywhere },
} as const;
export type UserName = keyof typeof USERS;

/** In the addresses Africa's Talking calls back (notify-svc). */
export const CALLBACK_SECRET = "a secret in africa's talking's callbacks";

export interface Stack {
  site: string;
  signIn: SignInServer;
  services: Services<ServiceName>;
  knowPerson(person: KnownPerson): Promise<void>;
  close(): Promise<void>;
}

export async function startStack(at: { pgUrl: string; redisUrl: string }): Promise<Stack> {
  const { pgUrl, redisUrl } = at;
  const sitePort = await freePort();
  const site = `http://localhost:${String(sitePort)}`;
  const [signIn, rabbit, vault, anchors, mailpit, kafka] = await Promise.all([
    startSignInServer(site, USERS),
    startRabbitMq(),
    startVault(),
    mkdtemp(join(tmpdir(), "admin-web-anchors-")),
    // notify-svc's text messages, as on a developer's machine.
    startMailpit(),
    startRedpanda(),
  ]);
  // As the stack has it: everyone signs in, and writes only their own topics (ADR-0016).
  const passwordOf = (user: string) => `${user}-for-tests`;
  await createTopics(kafka.brokers, [...ALL_TOPICS]);
  await secureKafka(kafka.rpk, { admin: passwordOf("admin"), of: passwordOf });
  await secureRabbit(rabbit.ctl, passwordOf("payout-svc"));
  const { auth } = signIn;
  const { rootToken } = await openVault(vault.url, undefined);
  const vaultToken = await provisionVault(vault.url, rootToken);
  const secret = "a secret between payout-svc and the simulator";

  const services = await startServices<ServiceName>({
    pgUrl,
    brokers: kafka.brokers,
    names: [
      "api-gateway",
      "ledger-svc",
      "risk-svc",
      "payout-svc",
      "registry-svc",
      "vault-svc",
      "audit-svc",
      "rail-simulator",
      "recon-svc",
      "notify-svc",
      "insights-svc",
    ],
    all: SERVICE_NAMES,
    kafkaPasswordOf: passwordOf,
    keys: auth,
    env: (urlOf) => {
      const callbacks = `${urlOf("payout-svc")}/rail-callbacks`;
      return {
        "api-gateway": {
          AUTH_ISSUER: auth.issuer,
          AUTH_JWKS_URL: signIn.keysUrl,
          CORS_ORIGINS: site,
          REDIS_URL: redisUrl,
        },
        "payout-svc": {
          RABBITMQ_URL: rabbit.urlFor("payout-svc", passwordOf("payout-svc")),
          REDIS_URL: redisUrl,
          RAIL_SIMULATOR_SECRET: secret,
          RAIL_CALLBACK_BASE_URL: callbacks,
        },
        "rail-simulator": { RAIL_SIMULATOR_SECRET: secret, RAIL_CALLBACK_BASE_URL: callbacks },
        "vault-svc": { VAULT_ADDR: vault.url, VAULT_TOKEN_VAULT_SVC: vaultToken },
        "audit-svc": { AUDIT_ANCHOR_DIR: anchors },
        "notify-svc": { SMTP_URL: mailpit.smtpUrl, BENEFICIARY_CALLBACK_SECRET: CALLBACK_SECRET },
      };
    },
  });
  await seed(services, auth);

  const outDir = fileURLToPath(new URL("../build/test", import.meta.url));
  // Read by vite.config.ts.
  process.env["AUTH_ISSUER"] = auth.issuer;
  await build({ root, logLevel: "warn", mode: "production", build: { outDir, emptyOutDir: true } });
  const server = await preview({
    root,
    logLevel: "warn",
    build: { outDir },
    preview: {
      port: sitePort,
      host: "localhost",
      open: false,
      headers: headersFor(auth.issuer),
      proxy: { "/api": { target: services.urlOf("api-gateway") } },
    },
  });
  return {
    site,
    signIn,
    services,
    knowPerson: (person) => knowPerson(services, signIn.auth, person),
    close: async () => {
      await server.close();
      services.stop();
      signIn.close();
      await Promise.all([
        rabbit.stop(),
        vault.stop(),
        mailpit.stop(),
        kafka.stop(),
        rm(anchors, { recursive: true }),
      ]);
    },
  };
}

export interface KnownPerson {
  country: string;
  nationalId: string;
  fullName: string;
  dateOfBirth: string;
  phone: string;
}
/** Makes somebody known to the simulator's ID register, with their phone in their name. */
async function knowPerson(
  services: Services<ServiceName>,
  auth: SignInServer["auth"],
  person: KnownPerson,
): Promise<void> {
  const response = await fetch(`${services.urlOf("rail-simulator")}/people`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${await auth.serviceToken("registry-svc", "rail-simulator")}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      country: person.country,
      national_id: person.nationalId,
      full_name: person.fullName,
      date_of_birth: person.dateOfBirth,
      numbers: [{ number: person.phone }],
    }),
  });
  if (!response.ok) throw new Error(`rail-simulator answered ${String(response.status)}`);
}

/** The demo's people, the rails' floats, and 2,000 dollars for each programme. */
async function seed(services: Services<ServiceName>, auth: SignInServer["auth"]): Promise<void> {
  const registry = createPool({
    url: services.databaseOf("registry-svc"),
    applicationName: "seed",
  });
  const ledger = createPool({ url: services.databaseOf("ledger-svc"), applicationName: "seed" });
  const asRegistry = (to: ServiceName) => ({
    baseUrl: services.urlOf(to),
    token: () => auth.serviceToken("registry-svc", to),
  });
  try {
    await seedRegistry({
      pool: registry,
      vault: httpVault(asRegistry("vault-svc")),
      ledger: httpLedger(asRegistry("ledger-svc")),
      logger: createLogger({ service: "seed", level: "silent" }),
      // The simulator's ID register knows them, as it does in the demo.
      keepPerson: (person, country) => knowPerson(services, auth, { ...person, country }),
    });
    await seedFloats(ledger);
    for (const { programme } of DEMO) {
      const amount = money(200_000n, "USD");
      await post(
        ledger,
        {
          sourceType: "test",
          sourceId: programme.id,
          postingKind: "funded",
          fxRateId: null,
          lines: [
            { account: "bank_cash:USD", side: "debit", amount },
            { account: programmeFund(programme.id), side: "credit", amount },
          ],
        },
        { type: "service", id: "ledger-svc" },
      );
    }
  } finally {
    await registry.end();
    await ledger.end();
  }
}
