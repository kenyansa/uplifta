// Who may do what in Kafka and RabbitMQ (ADR-0016), put into the brokers. The
// rules come from the table in packages/contracts. Used by `infra:up` and tests.
import { KAFKA_SERVICES, kafkaRightsOf } from "@uplifta/contracts";

/** Runs a command in the broker's container, and gives back what it printed. */
export type Run = (args: string[]) => string | Promise<string>;

export const KAFKA_ADMIN = "uplifta-admin";
/** The web console on a developer's machine: it reads everything and changes nothing. */
export const KAFKA_CONSOLE = "redpanda-console";
/** Everybody who signs in to Kafka with a password from `.env`, but the administrator. */
export const KAFKA_USERS: readonly string[] = [...KAFKA_SERVICES, KAFKA_CONSOLE];
const MECHANISM = "SCRAM-SHA-256";

/** One line of `rpk security acl list`. */
export interface Rule {
  principal: string;
  resource_type: "TOPIC" | "GROUP" | "CLUSTER";
  resource_name: string;
  resource_pattern_type: "LITERAL" | "PREFIXED";
  operation: "READ" | "WRITE" | "DESCRIBE" | "IDEMPOTENT_WRITE";
}

/** Every rule there should be, and no other. */
export function kafkaRules(): Rule[] {
  const rules: Rule[] = [];
  const allow = (
    user: string,
    resource: [Rule["resource_type"], string, Rule["resource_pattern_type"]?],
    ...operations: Rule["operation"][]
  ) => {
    const [resource_type, resource_name, resource_pattern_type = "LITERAL"] = resource;
    for (const operation of operations) {
      rules.push({
        principal: `User:${user}`,
        resource_type,
        resource_name,
        resource_pattern_type,
        operation,
      });
    }
  };
  for (const service of KAFKA_SERVICES) {
    const { writes, reads, groups } = kafkaRightsOf(service);
    for (const topic of writes) allow(service, ["TOPIC", topic], "WRITE", "DESCRIBE");
    for (const topic of reads) allow(service, ["TOPIC", topic], "READ", "DESCRIBE");
    if (groups !== undefined) allow(service, ["GROUP", groups, "PREFIXED"], "READ", "DESCRIBE");
    // Lets it repeat a write safely, and write nowhere it may not write anyway.
    if (writes.length > 0) allow(service, ["CLUSTER", "kafka-cluster"], "IDEMPOTENT_WRITE");
  }
  allow(KAFKA_CONSOLE, ["TOPIC", "*"], "READ", "DESCRIBE");
  allow(KAFKA_CONSOLE, ["GROUP", "*"], "DESCRIBE");
  allow(KAFKA_CONSOLE, ["CLUSTER", "kafka-cluster"], "DESCRIBE");
  return rules;
}

const keyOf = (rule: Rule) =>
  [
    rule.principal,
    rule.resource_type,
    rule.resource_name,
    rule.resource_pattern_type,
    rule.operation,
  ].join(" ");

/** As few commands as say it: those with the same operations share one. */
function flagsFor(rules: Rule[]): string[][] {
  const resources = new Map<string, Rule[]>();
  for (const rule of rules) {
    const key = [rule.principal, rule.resource_type, rule.resource_name].join(" ");
    resources.set(key, [...(resources.get(key) ?? []), rule]);
  }
  const commands = new Map<string, { flags: string[]; names: string[] }>();
  for (const same of resources.values()) {
    const [first] = same;
    if (first === undefined) continue;
    const operations = same.map(({ operation }) => operation.toLowerCase()).sort();
    const flags = ["--allow-principal", first.principal, "--operation", operations.join(",")];
    if (first.resource_type !== "CLUSTER") {
      flags.push("--resource-pattern-type", first.resource_pattern_type.toLowerCase());
    }
    const key = `${flags.join(" ")} ${first.resource_type}`;
    const command = commands.get(key) ?? { flags, names: [] };
    command.names.push(...(first.resource_type === "CLUSTER" ? [] : [first.resource_name]));
    if (first.resource_type === "CLUSTER") command.flags.push("--cluster");
    commands.set(key, command);
  }
  return [...commands].map(([key, { flags, names }]) => [
    ...flags,
    ...names.flatMap((name) => [key.endsWith("TOPIC") ? "--topic" : "--group", name]),
  ]);
}

/**
 * Gives every service its own user and exactly the rules above, takes away any
 * other rule, and then lets nobody in without signing in, Redpanda's admin API
 * included. Can be run again at any time, also on a volume from before.
 */
export async function secureKafka(
  rpk: Run,
  passwords: { admin: string; of: (user: string) => string },
): Promise<void> {
  const signIn = [
    ...["-X", `user=${KAFKA_ADMIN}`, "-X", `pass=${passwords.admin}`],
    ...["-X", `sasl.mechanism=${MECHANISM}`],
  ];
  const run = async (...args: string[]) => rpk([...args, ...signIn]);

  const known = new Set((await run("security", "user", "list")).split(/\s+/));
  const users: [string, string][] = [
    [KAFKA_ADMIN, passwords.admin],
    ...KAFKA_USERS.map((user): [string, string] => [user, passwords.of(user)]),
  ];
  for (const [user, password] of users) {
    if (password === "") throw new Error(`No Kafka password for ${user}`);
    const [verb, flag] = known.has(user) ? ["update", "--new-password"] : ["create", "--password"];
    await run("security", "user", verb, user, flag, password, "--mechanism", MECHANISM);
  }

  // Only an administrator may lock the admin API, and Kafka takes a password
  // only once it asks for one: so the rules come last. Until then a service
  // that signs in is refused everything.
  await run("cluster", "config", "set", "superusers", JSON.stringify([KAFKA_ADMIN]));
  await run("cluster", "config", "set", "enable_sasl", "true");
  await run("cluster", "config", "set", "admin_api_require_auth", "true");

  const wanted = new Map(kafkaRules().map((rule) => [keyOf(rule), rule]));
  const listed = JSON.parse(await run("security", "acl", "list", "--format", "json")) as {
    matches: Rule[] | null;
  };
  const found = new Map((listed.matches ?? []).map((rule) => [keyOf(rule), rule]));
  const missing = [...wanted].filter(([key]) => !found.has(key)).map(([, rule]) => rule);
  const extra = [...found].filter(([key]) => !wanted.has(key)).map(([, rule]) => rule);
  for (const flags of flagsFor(missing)) await run("security", "acl", "create", ...flags);
  for (const flags of flagsFor(extra)) {
    await run("security", "acl", "delete", ...flags, "--no-confirm");
  }
}

/** The one service that uses RabbitMQ. All that it makes there begins with `payout.` */
export const RABBITMQ_SERVICE = "payout-svc";
const PAYOUT_ONLY = "^payout\\.";

/** `rabbitmqctl` in the container. */
export async function secureRabbit(ctl: Run, password: string): Promise<void> {
  if (password === "") throw new Error(`No RabbitMQ password for ${RABBITMQ_SERVICE}`);
  const users = JSON.parse(await ctl(["list_users", "--quiet", "--formatter", "json"])) as {
    user: string;
  }[];
  const verb = users.some(({ user }) => user === RABBITMQ_SERVICE) ? "change_password" : "add_user";
  await ctl([verb, RABBITMQ_SERVICE, password]);
  // What it may make, write to and read from.
  await ctl([
    "set_permissions",
    "-p",
    "/",
    RABBITMQ_SERVICE,
    PAYOUT_ONLY,
    PAYOUT_ONLY,
    PAYOUT_ONLY,
  ]);
}
