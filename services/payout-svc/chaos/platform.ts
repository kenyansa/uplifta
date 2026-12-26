// Everything that pays a beneficiary, as it really runs: each service a
// process of its own, with real Postgres, Kafka, RabbitMQ, Redis and Vault.
// Only the rails are simulated, and no waiting time is shortened.
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SERVICE_NAMES, type ServiceName } from "@uplifta/auth";
import { createTestAuth } from "@uplifta/auth/testing";
import {
  ALL_TOPICS,
  PAYOUT_CURRENCY,
  RAILS,
  uuidV7,
  type PayoutCountry,
  type Rail,
} from "@uplifta/contracts";
import { createPool, type Pool } from "@uplifta/db";
import { createLogger } from "@uplifta/logger";
import { money } from "@uplifta/money";
import {
  createTopics,
  startRabbitMq,
  startPrometheus,
  startRedpanda,
  startServices,
  startVault,
} from "@uplifta/test-utils";
import { secureKafka, secureRabbit } from "../../../scripts/lib/broker-access.ts";
import { openVault, provisionVault } from "../../../scripts/lib/vault.ts";
import { seedFloats } from "../../ledger-svc/seed/floats.ts";
import { LEDGER } from "../../ledger-svc/src/audit.ts";
import { programmeFund } from "../../ledger-svc/src/chart.ts";
import { post } from "../../ledger-svc/src/posting.ts";
import type { Settings } from "../../rail-simulator/src/settings.ts";
import { httpLedger } from "../../registry-svc/src/ledger.ts";
import { createCycle, createProgramme, openAccounts } from "../../registry-svc/src/programmes.ts";
import { httpVault } from "../../registry-svc/src/vault.ts";

const everywhere = { countries: ["*"], programmes: ["*"] };
const USERS = {
  maker: { id: "0a000000-0000-4000-8000-00000000000a", roles: ["finance_maker"], ...everywhere },
  first: { id: "0b000000-0000-4000-8000-00000000000b", roles: ["finance_approver"], ...everywhere },
  second: {
    id: "0c000000-0000-4000-8000-00000000000c",
    roles: ["finance_approver"],
    ...everywhere,
  },
  auditor: { id: "1a000000-0000-4000-8000-00000000001a", roles: ["auditor"], ...everywhere },
  admin: { id: "1b000000-0000-4000-8000-00000000001b", roles: ["admin"], ...everywhere },
} as const;
type UserName = keyof typeof USERS;

/** The smallest amounts that every rail of the country takes, or close to it. */
const AMOUNT: Record<PayoutCountry, bigint> = {
  KE: 100_000n,
  UG: 10_000n,
  TZ: 1_000_000n,
  MW: 1_000_000n,
  BW: 10_000n,
};
export const amountIn = (country: PayoutCountry) =>
  money(AMOUNT[country], PAYOUT_CURRENCY[country]);

const PHONE: Record<PayoutCountry, (n: number) => string> = {
  KE: (n) => `+2541${String(90_000_000 + n)}`,
  UG: (n) => `+2567${String(90_000_000 + n)}`,
  TZ: (n) => `+2556${String(90_000_000 + n)}`,
  MW: (n) => `+2658${String(90_000_000 + n)}`,
  BW: (n) => `+2677${String(9_000_000 + n)}`,
};

export const railsOf = (country: PayoutCountry): Rail[] =>
  (Object.keys(RAILS) as Rail[]).filter((rail) => RAILS[rail].country === country);

const USED = [
  "ledger-svc",
  "risk-svc",
  "payout-svc",
  "registry-svc",
  "vault-svc",
  "audit-svc",
  "rail-simulator",
] as const satisfies readonly ServiceName[];
export type Used = (typeof USED)[number];

export interface Programme {
  id: string;
  cycleId: string;
  country: PayoutCountry;
  people: number;
}

/** Looks until it finds something. What it was waiting for is in the error. */
export async function until<T>(
  what: string,
  look: () => Promise<T | undefined | false>,
  { withinMs = 120_000, everyMs = 250 } = {},
): Promise<T> {
  const end = Date.now() + withinMs;
  for (;;) {
    const found = await look();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > end) throw new Error(`waited too long for ${what}`);
    await sleep(everyMs);
  }
}

export type Platform = Awaited<ReturnType<typeof startPlatform>>;

export async function startPlatform(at: { pgUrl: string; redisUrl: string }) {
  const { pgUrl, redisUrl } = at;
  const [auth, kafka, rabbit, vault, anchors] = await Promise.all([
    createTestAuth(),
    startRedpanda(),
    startRabbitMq(),
    startVault(),
    mkdtemp(join(tmpdir(), "chaos-anchors-")),
  ]);
  await createTopics(kafka.brokers, [...ALL_TOPICS]);
  // As the stack has it: everyone signs in, and writes only their own topics.
  const passwordOf = (user: string) => `${user}-for-tests`;
  await Promise.all([
    secureKafka(kafka.rpk, { admin: passwordOf("admin"), of: passwordOf }),
    secureRabbit(rabbit.ctl, passwordOf("payout-svc")),
  ]);
  const { rootToken } = await openVault(vault.url, undefined);
  const vaultToken = await provisionVault(vault.url, rootToken);
  const secret = "a secret between payout-svc and the simulator";
  const services = await startServices<ServiceName>({
    pgUrl,
    brokers: kafka.brokers,
    names: USED,
    all: SERVICE_NAMES,
    keys: auth,
    kafkaPasswordOf: passwordOf,
    env: (urlOf) => {
      const callbacks = `${urlOf("payout-svc")}/rail-callbacks`;
      const own: Partial<Record<Used, Record<string, string>>> = {
        "payout-svc": {
          RABBITMQ_URL: rabbit.urlFor("payout-svc", passwordOf("payout-svc")),
          REDIS_URL: redisUrl,
          RAIL_SIMULATOR_SECRET: secret,
          RAIL_CALLBACK_BASE_URL: callbacks,
        },
        "rail-simulator": { RAIL_SIMULATOR_SECRET: secret, RAIL_CALLBACK_BASE_URL: callbacks },
        "vault-svc": { VAULT_ADDR: vault.url, VAULT_TOKEN_VAULT_SVC: vaultToken },
        "audit-svc": { AUDIT_ANCHOR_DIR: anchors },
      };
      // On every address, so that the test's Prometheus, in a container, can
      // scrape them: on Linux it reaches the host by the bridge's address.
      return Object.fromEntries(USED.map((name) => [name, { HOST: "0.0.0.0", ...own[name] }]));
    },
  });
  // Watched as the stack is watched, with the same alerts (§13.1, D49).
  const prometheus = await startPrometheus([
    ...USED.map((name) => ({ job: name, address: new URL(services.urlOf(name)).host })),
    { job: "rabbitmq", address: rabbit.metrics },
    {
      job: "rabbitmq-queues",
      address: rabbit.metrics,
      path: "/metrics/detailed",
      params: { family: ["queue_coarse_metrics"] },
    },
    { job: "redpanda", address: kafka.metrics, path: "/public_metrics" },
  ]);
  const poolOf = (name: Used) =>
    createPool({ url: services.databaseOf(name), applicationName: "chaos", max: 4 });
  // To look, and to put people and money there before anything starts.
  const db = Object.fromEntries(USED.map((name) => [name, poolOf(name)])) as Record<Used, Pool>;
  const asRegistry = (to: ServiceName) => ({
    baseUrl: services.urlOf(to),
    token: () => auth.serviceToken("registry-svc", to),
    timeoutMs: 60_000,
  });

  async function ask(user: UserName, to: Used, method: string, path: string, body?: object) {
    const response = await fetch(services.urlOf(to) + path, {
      method,
      headers: {
        authorization: `Bearer ${await auth.userContext(USERS[user], to)}`,
        ...(body && { "content-type": "application/json" }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    const answer = (await response.json()) as Record<string, unknown>;
    if (!response.ok) {
      throw new Error(`${to} answered ${String(response.status)} ${String(answer["code"])}`);
    }
    return answer;
  }

  const numbers = new Set<string>();
  let people = 0;

  return {
    ...services,
    kafka,
    rabbit,
    prometheus,
    db,
    ask,
    /** Every phone and account number there is, to look for where none may be. */
    numbers,

    /** A programme with approved people, on every rail of its country in turn, and the money for it. */
    async programme(name: string, country: PayoutCountry, count: number): Promise<Programme> {
      const id = uuidV7();
      const cycleId = uuidV7();
      const actor = { type: "system", id: "chaos" } as const;
      // Every number is registered by an agent that two people let in (KYB-3).
      const agent = `agent-chaos-${country.toLowerCase()}`;
      const { publicKey } = generateKeyPairSync("ed25519");
      await db["registry-svc"].query(
        `INSERT INTO agents (id, country, public_key, status, proposed_by, approved_by)
         VALUES ($1, $2, $3, 'approved', 'chaos-one', 'chaos-two')
         ON CONFLICT (id) DO NOTHING`,
        [agent, country, publicKey.export({ format: "der", type: "spki" }).toString("base64")],
      );
      await createProgramme(db["registry-svc"], { id, name, country }, actor);
      await createCycle(
        db["registry-svc"],
        {
          id: cycleId,
          programmeId: id,
          name: "First transfer",
          amount: amountIn(country),
          payOn: "2027-01-15",
        },
        actor,
      );
      const logger = createLogger({ service: "chaos", level: "silent" });
      await openAccounts(db["registry-svc"], httpLedger(asRegistry("ledger-svc")), logger);
      const fund = money(1_000_000_000n, "USD");
      await post(
        db["ledger-svc"],
        {
          sourceType: "test",
          sourceId: id,
          postingKind: "funded",
          fxRateId: null,
          lines: [
            { account: "bank_cash:USD", side: "debit", amount: fund },
            { account: programmeFund(id), side: "credit", amount: fund },
          ],
        },
        LEDGER,
      );

      const tokens = httpVault(asRegistry("vault-svc"));
      const rails = railsOf(country);
      const groups: number[][] = [];
      for (let n = 0; n < count; n += 20) {
        groups.push(
          Array.from({ length: Math.min(20, count - n) }, (_, more) => people + n + more),
        );
      }
      people += count;
      const enrol = async () => {
        for (let group = groups.pop(); group !== undefined; group = groups.pop()) {
          const each = group.map((n) => {
            const rail = rails[n % rails.length];
            if (rail === undefined) throw new Error(`no rail in ${country}`);
            const kind = RAILS[rail].pays;
            const value = kind === "phone" ? PHONE[country](n) : `ACC${String(700_000_000 + n)}`;
            numbers.add(value.replace(/^\+|^ACC/, ""));
            return { id: uuidV7(), instrument: uuidV7(), rail, kind, value };
          });
          const numberTokens = await tokens.tokenise(
            uuidV7(),
            country,
            each.map(({ kind, value }) => ({ kind, value })),
          );
          const made = (kind: string) =>
            each.map(
              ({ id: of }) =>
                `tok_${kind}_${createHash("md5").update(`${kind} ${of}`).digest("hex")}`,
            );
          // Their names are nobody's: nothing on the way of a payment opens them.
          await db["registry-svc"].query(
            `INSERT INTO beneficiaries (id, programme_id, country, status, language,
               full_name_token, national_id_token, date_of_birth_token)
             SELECT id, $1, $2, 'approved', 'en', name, national, born
               FROM unnest($3::uuid[], $4::text[], $5::text[], $6::text[])
                 AS p (id, name, national, born)`,
            [
              id,
              country,
              each.map((person) => person.id),
              made("full_name"),
              made("national_id"),
              made("date_of_birth"),
            ],
          );
          // Approved, so already looked at: one agent registered them all, which
          // the registry's look at numbers would otherwise hold (KYB-5).
          await db["registry-svc"].query(
            `INSERT INTO payout_instruments
               (id, beneficiary_id, country, rail, number_token, bank_code, agent_id,
                sharing_checked_at)
             SELECT id, person, $1, rail, number, bank, $7, now()
               FROM unnest($2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::text[])
                 AS i (id, person, rail, number, bank)`,
            [
              country,
              each.map(({ instrument }) => instrument),
              each.map((person) => person.id),
              each.map(({ rail }) => rail),
              numberTokens,
              each.map(({ kind }) => (kind === "account" ? "BANK01" : null)),
              agent,
            ],
          );
        }
      };
      await Promise.all(Array.from({ length: 8 }, enrol));
      return { id, cycleId, country, people: count };
    },

    /** Enough of our money at every rail, and ten million dollars more. */
    fillFloats: () => seedFloats(db["ledger-svc"], money(1_000_000_000n, "USD")),

    async misbehave(rails: readonly Rail[], settings: Settings): Promise<void> {
      for (const rail of rails) {
        await ask("admin", "rail-simulator", "PUT", `/settings/${rail}`, settings);
      }
    },

    /** Prepared by one person, approved by two others. Returns the batch's id. */
    async pay(programme: Programme, withinMs = 120_000): Promise<string> {
      const id = uuidV7();
      const body = { batch_id: id, cycle_id: programme.cycleId };
      await ask("maker", "payout-svc", "POST", "/batches", body);
      const { version } = await until(
        "the batch to be screened",
        async () => {
          const batch = await ask("maker", "payout-svc", "GET", `/batches/${id}`);
          return batch["status"] === "risk_screened" && batch;
        },
        { withinMs },
      );
      const approve = (user: UserName) =>
        ask(user, "payout-svc", "POST", `/batches/${id}/approve`, { version });
      const { status } = await approve("first");
      if (status === "risk_screened") await approve("second");
      return id;
    },

    /** How many payments of a batch there are in each state. */
    async progress(batchId: string): Promise<Record<string, number>> {
      const { rows } = await db["payout-svc"].query<{ status: string; count: number }>(
        `SELECT status, count(*)::integer AS count FROM transfers
          WHERE batch_id = $1 GROUP BY status`,
        [batchId],
      );
      return Object.fromEntries(rows.map(({ status, count }) => [status, count]));
    },

    /** Why the payments of a batch that wait for a person do, and how many. */
    async reviews(batchId: string): Promise<Record<string, number>> {
      const { rows } = await db["payout-svc"].query<{ reason: string | null; count: number }>(
        `SELECT reason, count(*)::integer AS count FROM transfers
          WHERE batch_id = $1 AND status = 'manual_review' GROUP BY reason`,
        [batchId],
      );
      return Object.fromEntries(rows.map(({ reason, count }) => [reason ?? "none", count]));
    },

    async close(): Promise<void> {
      services.stop();
      await Promise.all(Object.values(db).map((pool) => pool.end()));
      await Promise.all([
        kafka.stop(),
        rabbit.stop(),
        prometheus.stop(),
        vault.stop(),
        rm(anchors, { recursive: true, force: true }),
      ]);
    },
  };
}
