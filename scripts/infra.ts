// Local infrastructure commands (PLAN 0.3).
//
//   npm run infra:up      generate local secrets if missing, start, wait until healthy
//   npm run infra:down    stop the stack, keep its data
//   npm run infra:reset   stop the stack, DELETE its data volumes, start fresh
//   npm run infra:rotate-key   make a new version of Vault's key; vault-svc re-wraps
//   npm run infra:check   prove every container is healthy and DB roles are isolated
//
// Runs directly on Node 24 (type stripping), so it uses only erasable TypeScript.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { styleText } from "node:util";
import { SERVICE_NAMES, formatPublicKeys, generateServiceKey } from "@uplifta/auth";
import {
  ALL_TOPICS,
  KAFKA_SERVICES,
  TOPICS as EVENT_TOPICS,
  kafkaRightsOf,
} from "@uplifta/contracts";
import pg from "pg";
import { KAFKA_USERS, RABBITMQ_SERVICE, secureKafka, secureRabbit } from "./lib/broker-access.ts";
import { applyRealm, signIn } from "./lib/keycloak.ts";
import {
  databaseName,
  fillMissingSecrets,
  kafkaPasswordVariable,
  ownerEntry,
  parseDatabases,
  parseEnv,
  passwordVariable,
  requiredLocalSecrets,
  serviceKeyVariable,
  setEnvValue,
} from "./lib/local-env.ts";
import { checkVault, openVault, provisionVault, rotateKey } from "./lib/vault.ts";

const root = join(import.meta.dirname, "..");
const envFile = join(root, ".env");
/** On the AWS demo's instance a second file changes the first (infra/aws/demo/stack). */
const overlay = process.env["UPLIFTA_COMPOSE_OVERLAY"]?.trim() ?? "";
const composeFiles = [
  join(root, "infra", "docker-compose.yml"),
  ...(overlay === "" ? [] : [join(root, overlay)]),
].flatMap((file) => ["-f", file]);
const databases = parseDatabases(
  readFileSync(join(root, "infra", "postgres", "databases.txt"), "utf8"),
);

const POSTGRES_PORT = 55432;

/**
 * Containers whose images have no shell, so Docker cannot health-check them.
 * They are checked from the host on these ready endpoints instead.
 */
const hostProbes: Record<string, string> = {
  "otel-collector": "http://127.0.0.1:13133/",
  loki: "http://127.0.0.1:3100/ready",
  tempo: "http://127.0.0.1:3200/ready",
};

function print(line: string): void {
  process.stdout.write(`${line}\n`);
}

function ensureLocalSecrets(): Map<string, string> {
  const current = existsSync(envFile)
    ? readFileSync(envFile, "utf8")
    : readFileSync(join(root, ".env.example"), "utf8");
  const passwords = fillMissingSecrets(current, requiredLocalSecrets(databases, KAFKA_USERS), () =>
    randomBytes(18).toString("hex"),
  );
  const keys = fillMissingSecrets(
    passwords.text,
    SERVICE_NAMES.map(serviceKeyVariable),
    generateServiceKey,
  );
  const filled = [...passwords.filled, ...keys.filled];
  // Always from the private keys, so the two cannot disagree.
  const env = parseEnv(keys.text);
  const publicKeys = formatPublicKeys(
    SERVICE_NAMES.map((name) => [name, env.get(serviceKeyVariable(name)) ?? ""] as const),
  );
  const text = setEnvValue(keys.text, "SERVICE_PUBLIC_KEYS", publicKeys);
  if (text !== current || !existsSync(envFile)) {
    writeFileSync(envFile, text, { mode: 0o600 });
    print(`Generated ${String(filled.length)} local secrets into .env (git-ignored).`);
  }
  return parseEnv(text);
}

/** `describe` stands in for the arguments in an error, where those hold a password. */
function compose(args: string[], options: { capture?: boolean; describe?: string } = {}): string {
  const result = spawnSync("docker", ["compose", "--env-file", envFile, ...composeFiles, ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: options.capture ? "pipe" : "inherit",
  });
  if (result.status !== 0) {
    if (options.capture) process.stderr.write(result.stderr);
    const what = options.describe ?? args.join(" ");
    throw new Error(`docker compose ${what} failed (exit ${String(result.status)})`);
  }
  return result.stdout;
}

const TOPIC_PARTITIONS = 3;

function existingTopics(): Set<string> {
  const list = compose(["exec", "-T", "redpanda", "rpk", "topic", "list", "--format", "json"], {
    capture: true,
  });
  return new Set((JSON.parse(list) as { name: string }[]).map((topic) => topic.name));
}

/**
 * Creates the event topics (spec §12) and the dead-letter topics. Nothing creates topics on the
 * fly: the outbox relay fails on an unknown one, so a typo cannot go unseen. Event topics keep
 * every event, as replays need (ADR-0014): Redpanda would delete them after a week.
 */
function createTopics(): void {
  const existing = existingTopics();
  const missing = ALL_TOPICS.filter((topic) => !existing.has(topic));
  if (missing.length > 0) {
    compose(
      [
        "exec",
        "-T",
        "redpanda",
        "rpk",
        "topic",
        "create",
        "-p",
        String(TOPIC_PARTITIONS),
        ...missing,
      ],
      { capture: true },
    );
    print(`Created ${String(missing.length)} Kafka topics.`);
  }
  compose(
    [
      "exec",
      "-T",
      "redpanda",
      "rpk",
      "topic",
      "alter-config",
      ...EVENT_TOPICS,
      "--set",
      "retention.ms=-1",
    ],
    { capture: true },
  );
}

/** A user for each service in both brokers, and no other way in (ADR-0016). */
async function secureBrokers(env: Map<string, string>): Promise<void> {
  const inside = (container: string, ...before: string[]) => {
    return (args: string[]) =>
      compose(["exec", "-T", container, ...before, ...args], {
        capture: true,
        describe: `exec ${container} (setting up its users)`,
      });
  };
  await secureKafka(inside("redpanda", "rpk"), {
    admin: env.get("KAFKA_ADMIN_PASSWORD") ?? "",
    of: (user) => env.get(kafkaPasswordVariable(user)) ?? "",
  });
  await secureRabbit(
    inside("rabbitmq", "su-exec", "rabbitmq", "rabbitmqctl"),
    env.get("RABBITMQ_PASSWORD_PAYOUT_SVC") ?? "",
  );
}

/**
 * Postgres runs its init scripts only on an empty volume. Running this one
 * again brings an existing volume up to date with databases.txt; what is
 * already there, passwords included, stays as it is.
 */
function provisionDatabases(): void {
  compose(
    ["exec", "-T", "postgres", "bash", "/docker-entrypoint-initdb.d/01-service-databases.sh"],
    { capture: true },
  );
}

const KEYCLOAK_URL = "http://localhost:8180";

const demoSecrets = (env: Map<string, string>) => ({
  password: env.get("DEMO_USER_PASSWORD") ?? "",
  otpSecret: env.get("DEMO_USER_OTP_SECRET") ?? "",
});

/** Loads the realm: roles, sign-in rules, apps and one test user per role. */
async function provisionRealm(env: Map<string, string>): Promise<void> {
  const outcome = await applyRealm(
    { url: KEYCLOAK_URL, password: env.get("KEYCLOAK_ADMIN_PASSWORD") ?? "" },
    readFileSync(join(root, "infra", "keycloak", "uplifta-realm.json"), "utf8"),
    demoSecrets(env),
    {
      connect: env.get("CONNECT_URL") ?? "",
      admin: env.get("ADMIN_URL") ?? "",
      field: env.get("FIELD_URL") ?? "",
    },
  );
  if (outcome === "kept") {
    print(
      "The Keycloak realm is out of date, but has users that are not in its file.\n" +
        "It was left as it is. To load the new one, and lose them: npm run infra:reset",
    );
  } else if (outcome !== "unchanged") {
    print(`Keycloak realm ${outcome}.`);
  }
}

const VAULT_URL = "http://127.0.0.1:8200";

function keepInEnv(values: Record<string, string>): void {
  let text = readFileSync(envFile, "utf8");
  for (const [name, value] of Object.entries(values)) text = setEnvValue(text, name, value);
  writeFileSync(envFile, text, { mode: 0o600 });
}

/** Sets Vault up the first time, unseals it every time, and gives vault-svc its token. */
async function provisionLocalVault(env: Map<string, string>): Promise<void> {
  const [unsealKey = "", rootToken = ""] = [
    env.get("VAULT_UNSEAL_KEY"),
    env.get("VAULT_ROOT_TOKEN"),
  ];
  const known = unsealKey === "" || rootToken === "" ? undefined : { unsealKey, rootToken };
  const secrets = await openVault(VAULT_URL, known, (made) => {
    keepInEnv({ VAULT_UNSEAL_KEY: made.unsealKey, VAULT_ROOT_TOKEN: made.rootToken });
    print("Set Vault up. Its unseal key is in .env (git-ignored): keep that file.");
  });
  const before = env.get("VAULT_TOKEN_VAULT_SVC") ?? "";
  const token = await provisionVault(VAULT_URL, secrets.rootToken, before);
  if (token !== before) keepInEnv({ VAULT_TOKEN_VAULT_SVC: token });
}

async function rotateVaultKey(): Promise<void> {
  const rootToken = ensureLocalSecrets().get("VAULT_ROOT_TOKEN") ?? "";
  const version = await rotateKey(VAULT_URL, rootToken);
  print(
    `Vault's key is now at version ${String(version)}. vault-svc re-wraps its data keys when it ` +
      "starts, and every night.",
  );
}

async function up(): Promise<void> {
  const env = ensureLocalSecrets();
  // Keycloak alone can take over five minutes on a busy machine.
  const start = ["up", "--detach", "--build", "--wait", "--wait-timeout", "600"];
  // The brokers first: they are open until they have their users, and the
  // console signs in as one of these when it starts, or stops.
  compose([...start, "redpanda", "rabbitmq"]);
  await secureBrokers(env);
  createTopics();
  compose(start);
  provisionDatabases();
  await provisionLocalVault(env);
  await provisionRealm(env);
  print("Infrastructure is up. Run `npm run infra:check` to verify it.");
}

function down(): void {
  ensureLocalSecrets();
  compose(["down", "--remove-orphans"]);
}

async function reset(): Promise<void> {
  ensureLocalSecrets();
  print("Deleting the local stack's data volumes and starting fresh.");
  compose(["down", "--volumes", "--remove-orphans"]);
  // They describe the audit chain that was just deleted. Kept, they would
  // rightly report that its rows are missing.
  rmSync(join(root, ".data", "audit-anchors"), { recursive: true, force: true });
  await up();
}

// --- check -----------------------------------------------------------------

interface Result {
  name: string;
  ok: boolean;
  detail: string;
}

async function httpOk(
  url: string,
  init: RequestInit = {},
): Promise<{ ok: boolean; status: number; body: string }> {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(5000) });
    return { ok: response.ok, status: response.status, body: await response.text() };
  } catch (error) {
    return { ok: false, status: 0, body: String(error) };
  }
}

/** Retries a host probe: Loki and Tempo answer 503 for a while after starting. */
async function httpOkWithin(
  url: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; body: string }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await httpOk(url);
    if (response.ok || Date.now() >= deadline) return response;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

async function checkContainers(): Promise<Result[]> {
  const config = JSON.parse(compose(["config", "--format", "json"], { capture: true })) as {
    services: Record<string, { healthcheck?: { disable?: boolean } }>;
  };
  const running = compose(["ps", "--all", "--format", "json"], { capture: true })
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as { Service: string; State: string; Health: string });

  const results: Result[] = [];
  for (const [service, definition] of Object.entries(config.services)) {
    const name = `container ${service}`;
    const container = running.find((c) => c.Service === service);
    if (container?.State !== "running") {
      results.push({ name, ok: false, detail: container ? container.State : "not created" });
      continue;
    }
    const probe = hostProbes[service];
    if (definition.healthcheck && definition.healthcheck.disable !== true) {
      results.push({ name, ok: container.Health === "healthy", detail: container.Health });
    } else if (probe) {
      const response = await httpOkWithin(probe, 60_000);
      results.push({ name, ok: response.ok, detail: `${probe} -> ${String(response.status)}` });
    } else {
      results.push({ name, ok: false, detail: "has no healthcheck and no host probe" });
    }
  }
  return results;
}

async function canConnect(
  user: string,
  password: string,
  database: string,
): Promise<{ ok: boolean; code: string }> {
  const client = new pg.Client({
    host: "127.0.0.1",
    port: POSTGRES_PORT,
    user,
    password,
    database,
    connectionTimeoutMillis: 5000,
  });
  try {
    await client.connect();
    await client.query("SELECT 1");
    return { ok: true, code: "" };
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return { ok: false, code: typeof code === "string" ? code : String(error) };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Each role connects to its own database and is refused by every other one. */
async function checkDatabaseIsolation(env: Map<string, string>): Promise<Result[]> {
  const targets = [...databases.map(({ name }) => databaseName(name)), "postgres", "template1"];
  const logins = databases.flatMap(({ name, separateOwner }) => [
    { entry: name, own: databaseName(name) },
    ...(separateOwner ? [{ entry: ownerEntry(name), own: databaseName(name) }] : []),
  ]);
  return Promise.all(
    logins.map(async ({ entry, own }): Promise<Result> => {
      const role = databaseName(entry);
      const password = env.get(passwordVariable(entry)) ?? "";
      const problems: string[] = [];
      for (const target of targets) {
        const { ok, code } = await canConnect(role, password, target);
        const shouldConnect = target === own;
        if (shouldConnect && !ok) problems.push(`cannot reach own database (${code})`);
        // 42501 = insufficient_privilege: refused by permissions, not by some other error.
        if (!shouldConnect && (ok || code !== "42501")) {
          problems.push(ok ? `reached ${target}` : `${target}: unexpected ${code}`);
        }
      }
      return {
        name: `db role ${role}`,
        ok: problems.length === 0,
        detail:
          problems.length === 0
            ? `own database only (refused by ${String(targets.length - 1)} others)`
            : problems.join("; "),
      };
    }),
  );
}

/** Where a separate role owns the database, the service's role must own and create nothing. */
async function checkSeparateOwners(env: Map<string, string>): Promise<Result[]> {
  return Promise.all(
    databases
      .filter((entry) => entry.separateOwner)
      .map(async ({ name }): Promise<Result> => {
        const role = databaseName(name);
        const client = new pg.Client({
          host: "127.0.0.1",
          port: POSTGRES_PORT,
          user: role,
          password: env.get(passwordVariable(name)) ?? "",
          database: role,
          connectionTimeoutMillis: 5000,
        });
        const result = { name: `db role ${role} limits`, ok: false };
        try {
          await client.connect();
          const { rows } = await client.query<{ problem: string }>(`
            SELECT 'may create in schema public' AS problem
             WHERE has_schema_privilege('public', 'CREATE')
            UNION ALL
            SELECT 'may use CREATE or TEMP on the database'
             WHERE has_database_privilege(current_database(), 'CREATE, TEMP')
            UNION ALL
            SELECT 'owns the database' FROM pg_database
             WHERE datname = current_database() AND pg_get_userbyid(datdba) = current_user
            UNION ALL
            SELECT 'owns ' || relname FROM pg_class WHERE pg_get_userbyid(relowner) = current_user
            UNION ALL
            SELECT 'is a member of ' || rolname FROM pg_roles
             WHERE rolname <> current_user AND pg_has_role(oid, 'MEMBER')`);
          return {
            ...result,
            ok: rows.length === 0,
            detail: rows.map((row) => row.problem).join("; ") || `${role}_owner owns the database`,
          };
        } catch (error) {
          return { ...result, detail: String(error) };
        } finally {
          await client.end().catch(() => undefined);
        }
      }),
  );
}

async function checkFeatures(env: Map<string, string>): Promise<Result[]> {
  const basic = (user: string, password: string) => ({
    headers: { authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}` },
  });

  const rabbit = await httpOk(
    "http://127.0.0.1:15672/api/overview",
    basic("uplifta", env.get("RABBITMQ_PASSWORD") ?? ""),
  );

  // Signing in as staff proves the realm, the demo users and their second factor.
  const signedIn = await signIn({
    issuer: `${KEYCLOAK_URL}/realms/uplifta`,
    client: "admin-web",
    redirectUri: "http://localhost:5172/auth/callback",
    username: "auditor",
    waitForNextCode: true,
    ...demoSecrets(env),
  }).then(
    () => "the auditor signs in with a one-time code",
    (error: unknown) => error as Error,
  );

  const grafana = await httpOk(
    "http://127.0.0.1:3300/api/datasources",
    basic("admin", env.get("GRAFANA_ADMIN_PASSWORD") ?? ""),
  );
  const datasources = grafana.ok
    ? (JSON.parse(grafana.body) as { type: string }[]).map((d) => d.type).sort()
    : [];

  const topics = existingTopics();
  const missing = ALL_TOPICS.filter((topic) => !topics.has(topic));

  const vault = await checkVault(VAULT_URL, env.get("VAULT_TOKEN_VAULT_SVC") ?? "");

  return [
    { name: "vault", ...vault },
    {
      name: "kafka topics",
      ok: missing.length === 0,
      detail: missing.length === 0 ? `${String(ALL_TOPICS.length)} topics` : missing.join(", "),
    },
    {
      name: "rabbitmq management",
      ok: rabbit.ok,
      detail: rabbit.ok ? "signs in" : `refused (${String(rabbit.status)})`,
    },
    {
      name: "keycloak realm uplifta",
      ok: typeof signedIn === "string",
      detail: typeof signedIn === "string" ? signedIn : signedIn.message,
    },
    {
      name: "grafana datasources",
      ok: ["loki", "prometheus", "tempo"].every((t) => datasources.includes(t)),
      detail: datasources.join(", ") || `none (${String(grafana.status)})`,
    },
  ];
}

/** Asks the brokers themselves what each service may see there (ADR-0016). */
function checkBrokerAccess(env: Map<string, string>): Result[] {
  // Nobody signed in: rpk's own user comes from the container's environment.
  const listTopics = (signIn: string[]) => {
    const said = compose(
      [
        ...["exec", "-T", "redpanda", "sh", "-c"],
        'unset RPK_USER RPK_PASS RPK_SASL_MECHANISM; rpk topic list --format json "$@" 2>/dev/null || echo refused',
        ...["sh", ...signIn],
      ],
      { capture: true, describe: "exec redpanda (listing topics)" },
    ).trim();
    return said === "refused"
      ? undefined
      : (JSON.parse(said) as { name: string }[]).map(({ name }) => name).sort();
  };
  const anonymous = listTopics([]);
  const wrong = KAFKA_SERVICES.filter((service) => {
    const { writes, reads } = kafkaRightsOf(service);
    const password = env.get(kafkaPasswordVariable(service)) ?? "";
    const seen = listTopics([
      ...["-X", `user=${service}`, "-X", `pass=${password}`],
      ...["-X", "sasl.mechanism=SCRAM-SHA-256"],
    ]);
    return seen?.join() !== [...new Set([...writes, ...reads])].sort().join();
  });

  const permissions = JSON.parse(
    compose(
      [
        ...["exec", "-T", "rabbitmq", "su-exec", "rabbitmq", "rabbitmqctl", "--quiet"],
        ...["list_user_permissions", RABBITMQ_SERVICE, "--formatter", "json"],
      ],
      { capture: true },
    ),
  ) as { configure: string; write: string; read: string }[];
  const narrow =
    permissions.length === 1 &&
    permissions.every((p) =>
      [p.configure, p.write, p.read].every((pattern) => pattern.startsWith("^payout")),
    );
  return [
    {
      name: "kafka asks for a sign-in",
      ok: anonymous === undefined,
      detail: anonymous === undefined ? "refused without one" : "anybody may come in",
    },
    {
      name: "kafka access by service",
      ok: wrong.length === 0,
      detail:
        wrong.length === 0
          ? `${String(KAFKA_SERVICES.length)} services, each its own topics`
          : `not as in the table: ${wrong.join(", ")}`,
    },
    {
      name: "rabbitmq access",
      ok: narrow,
      detail: narrow
        ? `${RABBITMQ_SERVICE} only what begins with payout.`
        : JSON.stringify(permissions),
    },
  ];
}

async function check(): Promise<boolean> {
  const env = ensureLocalSecrets();
  const results = [
    ...(await checkContainers()),
    ...(await checkDatabaseIsolation(env)),
    ...(await checkSeparateOwners(env)),
    ...(await checkFeatures(env)),
    ...checkBrokerAccess(env),
  ];
  const width = Math.max(...results.map((r) => r.name.length));
  for (const r of results) {
    const mark = r.ok ? styleText("green", "PASS") : styleText("red", "FAIL");
    print(`${mark}  ${r.name.padEnd(width)}  ${r.detail}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  print(
    failed === 0
      ? `\nAll ${String(results.length)} checks passed.`
      : `\n${String(failed)} of ${String(results.length)} checks failed.`,
  );
  return failed === 0;
}

// --- main --------------------------------------------------------------------

const command = process.argv[2] ?? "";
try {
  switch (command) {
    case "up":
      await up();
      break;
    case "down":
      down();
      break;
    case "reset":
      await reset();
      break;
    case "rotate-key":
      await rotateVaultKey();
      break;
    case "check":
      process.exitCode = (await check()) ? 0 : 1;
      break;
    default:
      process.stderr.write("usage: node scripts/infra.ts up|down|reset|rotate-key|check\n");
      process.exitCode = 2;
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
