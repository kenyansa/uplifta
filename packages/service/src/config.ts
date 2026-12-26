import {
  createAuthenticator,
  createServiceTokens,
  parsePrivateKey,
  parsePublicKeys,
  type Authenticate,
  type ServiceName,
} from "@uplifta/auth";
import { kafkaRightsOf } from "@uplifta/contracts";
import { z } from "zod";
import { iamSignIn } from "./msk.ts";

/** Where Kafka is and how to sign in there (ADR-0016). */
export interface KafkaConnection {
  brokers: string[];
  sasl?:
    | { mechanism: "SCRAM-SHA-256"; username: string; password: string }
    | { mechanism: "OAUTHBEARER"; token: () => Promise<string> };
  tls?: object;
}

export interface ServiceConfig {
  service: ServiceName;
  version: string;
  port: number;
  host: string;
  databaseUrl: string;
  /** Use only for migrations. The same as databaseUrl unless `separateOwner` is set. */
  migrationUrl: string;
  kafka: KafkaConnection;
  /** Every service's public key, to check callers with. */
  servicePublicKeys: string;
}

export interface ServiceConfigOptions {
  service: ServiceName;
  /** Used when PORT is not set. Each service has its own, so all can run at once. */
  port: number;
  /**
   * The database belongs to a second role, `<name>_owner`, that runs the
   * migrations ("+owner" in infra/postgres/databases.txt).
   */
  separateOwner?: boolean;
  env?: NodeJS.ProcessEnv;
}

const optional = z
  .string()
  .trim()
  .transform((value) => (value === "" ? undefined : value))
  .optional();

/**
 * The settings every service reads from the environment. Outside production
 * they default to the local stack (infra/docker-compose.yml) and the
 * service's own database role. In production nothing is assumed. Errors name
 * the variables, never their values.
 */
export function serviceConfig(options: ServiceConfigOptions): ServiceConfig {
  const env = options.env ?? process.env;
  const production = env["NODE_ENV"] === "production";
  const role = options.service.replaceAll("-", "_");
  const passwordVariable = `PG_PASSWORD_${role.toUpperCase()}`;
  const ownerPasswordVariable = `${passwordVariable}_OWNER`;
  const separateOwner = options.separateOwner === true;

  const result = z
    .object({
      PORT: z.coerce.number().int().min(0).max(65_535).default(options.port),
      HOST: optional,
      SERVICE_VERSION: optional,
      DATABASE_URL: optional,
      DATABASE_OWNER_URL: optional,
      KAFKA_BROKERS: optional,
      // `iam`: with the task's own role, on MSK. Otherwise with a password.
      KAFKA_SIGN_IN: z.enum(["", "password", "iam"]).default(""),
      AWS_REGION: optional,
      SERVICE_PUBLIC_KEYS: optional,
    })
    .safeParse(env);
  if (!result.success) {
    const names = result.error.issues.map((issue) => issue.path.join("."));
    throw new Error(`Invalid environment for ${options.service}: ${names.join(", ")}`);
  }
  const values = result.data;
  const password = env[passwordVariable]?.trim() ?? "";
  const ownerPassword = env[ownerPasswordVariable]?.trim() ?? "";

  const missing: string[] = [];
  if (values.DATABASE_URL === undefined && (production || password === "")) {
    missing.push(production ? "DATABASE_URL" : `DATABASE_URL or ${passwordVariable}`);
  }
  if (
    separateOwner &&
    values.DATABASE_OWNER_URL === undefined &&
    (production || ownerPassword === "")
  ) {
    missing.push(
      production ? "DATABASE_OWNER_URL" : `DATABASE_OWNER_URL or ${ownerPasswordVariable}`,
    );
  }
  const rights = kafkaRightsOf(options.service);
  const usesKafka = rights.writes.length > 0 || rights.reads.length > 0;
  const kafkaPasswordVariable = production
    ? "KAFKA_PASSWORD"
    : `KAFKA_PASSWORD_${role.toUpperCase()}`;
  const kafkaPassword = env[kafkaPasswordVariable]?.trim() ?? "";
  if (usesKafka) {
    if (values.KAFKA_BROKERS === undefined && production) missing.push("KAFKA_BROKERS");
    if (values.KAFKA_SIGN_IN === "iam") {
      if (values.AWS_REGION === undefined) missing.push("AWS_REGION");
    } else if (kafkaPassword === "" && (production || values.KAFKA_BROKERS === undefined)) {
      // Another broker than the local stack's, as in tests, may ask nobody.
      missing.push(kafkaPasswordVariable);
    }
  }
  const servicePublicKeys = values.SERVICE_PUBLIC_KEYS;
  if (servicePublicKeys === undefined) missing.push("SERVICE_PUBLIC_KEYS");
  if (missing.length > 0 || servicePublicKeys === undefined) {
    const hint = production ? "" : " (npm run infra:up fills in .env)";
    throw new Error(`Missing environment for ${options.service}: ${missing.join(", ")}${hint}`);
  }

  const localUrl = (user: string, secret: string) =>
    `postgres://${user}:${encodeURIComponent(secret)}@127.0.0.1:55432/${role}`;
  const databaseUrl = values.DATABASE_URL ?? localUrl(role, password);

  const kafka: KafkaConnection = {
    brokers: (values.KAFKA_BROKERS ?? "127.0.0.1:19092").split(",").map((b) => b.trim()),
    ...(values.KAFKA_SIGN_IN === "iam"
      ? iamSignIn(values.AWS_REGION ?? "")
      : kafkaPassword === ""
        ? {}
        : {
            sasl: {
              mechanism: "SCRAM-SHA-256" as const,
              username: options.service,
              password: kafkaPassword,
            },
          }),
  };

  return {
    service: options.service,
    version: values.SERVICE_VERSION ?? "dev",
    port: values.PORT,
    // Reachable from outside only where a container network is in front of it.
    host: values.HOST ?? (production ? "0.0.0.0" : "127.0.0.1"),
    databaseUrl,
    migrationUrl: separateOwner
      ? (values.DATABASE_OWNER_URL ?? localUrl(`${role}_owner`, ownerPassword))
      : databaseUrl,
    kafka,
    servicePublicKeys,
  };
}

/** Checks the tokens sent to this service: pass it to `createApp`. */
export const authenticatorFor = ({ service, servicePublicKeys }: ServiceConfig): Authenticate =>
  createAuthenticator({ service, serviceKeys: parsePublicKeys(servicePublicKeys) });

/** A service's private key: SERVICE_PRIVATE_KEY, or locally its own entry in .env. */
export function servicePrivateKey(
  service: ServiceName,
  env: NodeJS.ProcessEnv = process.env,
): ReturnType<typeof parsePrivateKey> {
  const local = `SERVICE_PRIVATE_KEY_${service.replaceAll("-", "_").toUpperCase()}`;
  const name = env["NODE_ENV"] === "production" ? "SERVICE_PRIVATE_KEY" : local;
  const text = env[name]?.trim() ?? "";
  if (text === "") throw new Error(`Missing environment for ${service}: ${name}`);
  return parsePrivateKey(text);
}

/** Makes the tokens this service calls others with. Only services that do need a key. */
export const serviceTokens = (service: ServiceName, env: NodeJS.ProcessEnv = process.env) =>
  createServiceTokens({ service, privateKey: servicePrivateKey(service, env) });
