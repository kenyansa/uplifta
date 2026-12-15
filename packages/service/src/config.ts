import { z } from "zod";

export interface ServiceConfig {
  service: string;
  version: string;
  port: number;
  host: string;
  databaseUrl: string;
  kafkaBrokers: string[];
}

export interface ServiceConfigOptions {
  service: string;
  /** Used when PORT is not set. Each service has its own, so all can run at once. */
  port: number;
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

  const result = z
    .object({
      PORT: z.coerce.number().int().min(0).max(65_535).default(options.port),
      HOST: optional,
      SERVICE_VERSION: optional,
      DATABASE_URL: optional,
      KAFKA_BROKERS: optional,
    })
    .safeParse(env);
  if (!result.success) {
    const names = result.error.issues.map((issue) => issue.path.join("."));
    throw new Error(`Invalid environment for ${options.service}: ${names.join(", ")}`);
  }
  const values = result.data;
  const password = env[passwordVariable]?.trim() ?? "";

  const missing: string[] = [];
  if (values.DATABASE_URL === undefined && (production || password === "")) {
    missing.push(production ? "DATABASE_URL" : `DATABASE_URL or ${passwordVariable}`);
  }
  if (values.KAFKA_BROKERS === undefined && production) missing.push("KAFKA_BROKERS");
  if (missing.length > 0) {
    throw new Error(`Missing environment for ${options.service}: ${missing.join(", ")}`);
  }

  return {
    service: options.service,
    version: values.SERVICE_VERSION ?? "dev",
    port: values.PORT,
    // Reachable from outside only where a container network is in front of it.
    host: values.HOST ?? (production ? "0.0.0.0" : "127.0.0.1"),
    databaseUrl:
      values.DATABASE_URL ??
      `postgres://${role}:${encodeURIComponent(password)}@127.0.0.1:55432/${role}`,
    kafkaBrokers: (values.KAFKA_BROKERS ?? "127.0.0.1:19092").split(",").map((b) => b.trim()),
  };
}
