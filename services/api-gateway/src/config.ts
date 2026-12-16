import { SERVICE_NAMES, type EdgeAuthenticatorOptions, type ServiceName } from "@uplifta/auth";

const LOCAL_ISSUER = "http://localhost:8180/realms/uplifta";
/** Connect, Admin and Field, as the Keycloak realm knows them. */
const LOCAL_ORIGINS = "http://localhost:5171,http://localhost:5172,http://localhost:5173";

export interface GatewayConfig {
  redisUrl: string;
  corsOrigins: string[];
  trustedProxies: string[];
  edge: Omit<EdgeAuthenticatorOptions, "serviceKeys">;
  upstreams: Partial<Record<ServiceName, string>>;
}

/**
 * The gateway's own settings. Outside production they default to the local
 * stack. Errors name the variables, never their values.
 */
export function gatewayConfig(
  services: Iterable<ServiceName>,
  env: NodeJS.ProcessEnv = process.env,
): GatewayConfig {
  const production = env["NODE_ENV"] === "production";
  const missing: string[] = [];
  const read = (name: string, local?: string): string => {
    const value = env[name]?.trim() ?? "";
    if (value !== "") return value;
    if (!production && local !== undefined) return local;
    missing.push(name);
    return "";
  };
  const list = (text: string) =>
    text
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== "");

  const password = env["REDIS_PASSWORD"]?.trim() ?? "";
  const redisUrl = read(
    "REDIS_URL",
    password === "" ? undefined : `redis://:${encodeURIComponent(password)}@127.0.0.1:16379`,
  );
  const issuer = read("AUTH_ISSUER", LOCAL_ISSUER);
  // Set it where the gateway reaches the provider at another address than users do.
  const jwksUrl = env["AUTH_JWKS_URL"]?.trim() ?? "";
  const corsOrigins = list(read("CORS_ORIGINS", LOCAL_ORIGINS));
  const upstreams: Partial<Record<ServiceName, string>> = {};
  for (const service of new Set(services)) {
    const local = `http://127.0.0.1:${String(4000 + SERVICE_NAMES.indexOf(service))}`;
    upstreams[service] = read(`${service.replaceAll("-", "_").toUpperCase()}_URL`, local);
  }
  if (missing.length > 0) {
    throw new Error(`Missing environment for api-gateway: ${missing.join(", ")}`);
  }
  return {
    redisUrl,
    corsOrigins,
    trustedProxies: list(env["TRUSTED_PROXIES"] ?? ""),
    edge: {
      issuer,
      userKeys: new URL(jwksUrl === "" ? `${issuer}/protocol/openid-connect/certs` : jwksUrl),
    },
    upstreams,
  };
}
