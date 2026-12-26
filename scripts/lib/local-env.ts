// Local infrastructure settings shared by `npm run infra:*` and its tests.
// Pure functions only: no file or network access here.

// Imports no package of ours: some scripts run with plain `node`, on the AWS
// demo too, where nothing is built.

export interface DatabaseEntry {
  name: string;
  /** Marked "+owner": a second role owns the database and runs its migrations. */
  separateOwner: boolean;
}

/** Entries of infra/postgres/databases.txt, in file order. */
export function parseDatabases(text: string): DatabaseEntry[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const [name = "", flag, ...extra] = line.split(/\s+/);
      if ((flag !== undefined && flag !== "+owner") || extra.length > 0) {
        throw new Error(`databases.txt: cannot read "${line}"`);
      }
      return { name, separateOwner: flag === "+owner" };
    });
}

/** Just the names, in file order. */
export function parseDatabaseList(text: string): string[] {
  return parseDatabases(text).map((entry) => entry.name);
}

/** The entry's owner role, named like an entry: `ledger-svc` -> `ledger-svc-owner`. */
export function ownerEntry(entry: string): string {
  return `${entry}-owner`;
}

/** Database and role name for an entry: `ledger-svc` -> `ledger_svc`. */
export function databaseName(entry: string): string {
  return entry.replaceAll("-", "_");
}

/** .env variable holding the role's password: `ledger-svc` -> `PG_PASSWORD_LEDGER_SVC`. */
export function passwordVariable(entry: string): string {
  return `PG_PASSWORD_${databaseName(entry).toUpperCase()}`;
}

/** .env variable holding a service's signing key: `SERVICE_PRIVATE_KEY_LEDGER_SVC`. */
export function serviceKeyVariable(service: string): string {
  return `SERVICE_PRIVATE_KEY_${databaseName(service).toUpperCase()}`;
}

/** .env variable holding a service's Kafka password: `KAFKA_PASSWORD_LEDGER_SVC`. */
export function kafkaPasswordVariable(user: string): string {
  return `KAFKA_PASSWORD_${databaseName(user).toUpperCase()}`;
}

/** Every secret the local stack needs, generated on first `infra:up`. */
export function requiredLocalSecrets(
  databases: readonly DatabaseEntry[],
  kafkaUsers: readonly string[],
): string[] {
  return [
    "POSTGRES_PASSWORD",
    "REDIS_PASSWORD",
    "RABBITMQ_PASSWORD",
    "RABBITMQ_PASSWORD_PAYOUT_SVC",
    "KAFKA_ADMIN_PASSWORD",
    ...kafkaUsers.map(kafkaPasswordVariable),
    "KEYCLOAK_ADMIN_PASSWORD",
    "GRAFANA_ADMIN_PASSWORD",
    "DEMO_USER_PASSWORD",
    "DEMO_USER_OTP_SECRET",
    "SIGNIN_SEALING_KEY",
    "DONATION_SEALING_KEY",
    "RAIL_SIMULATOR_SECRET",
    "BENEFICIARY_CALLBACK_SECRET",
    ...databases.flatMap(({ name, separateOwner }) => [
      passwordVariable(name),
      ...(separateOwner ? [passwordVariable(ownerEntry(name))] : []),
    ]),
  ];
}

/** Parses `KEY=value` lines of a .env file. Later lines win; comments are skipped. */
export function parseEnv(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line);
    if (match?.[1] !== undefined) {
      values.set(match[1], (match[2] ?? "").trim());
    }
  }
  return values;
}

/**
 * Returns the .env text with every required secret that is missing or empty
 * filled in by `generate`. Existing values are never changed, because the
 * Postgres volume keeps the passwords it was first initialised with.
 */
export function fillMissingSecrets(
  envText: string,
  required: readonly string[],
  generate: () => string,
): { text: string; filled: string[] } {
  const existing = parseEnv(envText);
  const filled: string[] = [];
  const lines = envText.split("\n");

  for (const name of required) {
    if ((existing.get(name) ?? "") !== "") continue;
    const value = generate();
    const index = lines.findIndex((line) => new RegExp(`^\\s*${name}\\s*=`).test(line));
    if (index === -1) {
      lines.splice(lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, `${name}=${value}`);
    } else {
      lines[index] = `${name}=${value}`;
    }
    filled.push(name);
  }

  return { text: lines.join("\n"), filled };
}

/** Returns the .env text with one variable set; adds it at the end if missing. */
export function setEnvValue(envText: string, name: string, value: string): string {
  const lines = envText.split("\n");
  const index = lines.findIndex((line) => new RegExp(`^\\s*${name}\\s*=`).test(line));
  if (index === -1) {
    lines.splice(lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, `${name}=${value}`);
  } else {
    lines[index] = `${name}=${value}`;
  }
  return lines.join("\n");
}
