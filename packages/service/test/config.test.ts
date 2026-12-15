import { describe, expect, it } from "vitest";
import { formatPublicKeys, generateServiceKey } from "@uplifta/auth";
import { createTestAuth } from "@uplifta/auth/testing";
import { authenticatorFor, serviceConfig, serviceTokens } from "../src/index.ts";

const base = { service: "ledger-svc", port: 4002 } as const;
const KEYS = { SERVICE_PUBLIC_KEYS: "payout-svc:abc" };

describe("serviceConfig", () => {
  it("defaults to the local stack, with the service's own role and database", () => {
    expect(serviceConfig({ ...base, env: { ...KEYS, PG_PASSWORD_LEDGER_SVC: "p@ss/1" } })).toEqual({
      service: "ledger-svc",
      version: "dev",
      port: 4002,
      host: "127.0.0.1",
      databaseUrl: "postgres://ledger_svc:p%40ss%2F1@127.0.0.1:55432/ledger_svc",
      migrationUrl: "postgres://ledger_svc:p%40ss%2F1@127.0.0.1:55432/ledger_svc",
      kafkaBrokers: ["127.0.0.1:19092"],
      auth: {
        issuer: "http://localhost:8180/realms/uplifta",
        jwksUrl: "http://localhost:8180/realms/uplifta/protocol/openid-connect/certs",
        servicePublicKeys: "payout-svc:abc",
      },
    });
  });

  it("takes everything from the environment when set", () => {
    const env = {
      NODE_ENV: "production",
      PORT: "8080",
      SERVICE_VERSION: "abc123",
      DATABASE_URL: "postgres://u:p@db/x",
      KAFKA_BROKERS: "k1:9092, k2:9092",
      AUTH_ISSUER: "https://id.example.org/realms/uplifta",
      AUTH_JWKS_URL: "http://keycloak:8080/certs",
      ...KEYS,
    };
    expect(serviceConfig({ ...base, env })).toEqual({
      service: "ledger-svc",
      version: "abc123",
      port: 8080,
      host: "0.0.0.0",
      databaseUrl: "postgres://u:p@db/x",
      migrationUrl: "postgres://u:p@db/x",
      kafkaBrokers: ["k1:9092", "k2:9092"],
      auth: {
        issuer: "https://id.example.org/realms/uplifta",
        jwksUrl: "http://keycloak:8080/certs",
        servicePublicKeys: "payout-svc:abc",
      },
    });
  });

  it("in production refuses to fall back to local defaults", () => {
    expect(() => serviceConfig({ ...base, env: { NODE_ENV: "production" } })).toThrow(
      /DATABASE_URL.*KAFKA_BROKERS.*AUTH_ISSUER.*SERVICE_PUBLIC_KEYS/s,
    );
  });

  it("migrates as the owner role when the database has a separate owner", () => {
    const options = { ...base, separateOwner: true };
    const local = { ...KEYS, PG_PASSWORD_LEDGER_SVC: "app", PG_PASSWORD_LEDGER_SVC_OWNER: "own" };
    expect(serviceConfig({ ...options, env: local })).toMatchObject({
      databaseUrl: "postgres://ledger_svc:app@127.0.0.1:55432/ledger_svc",
      migrationUrl: "postgres://ledger_svc_owner:own@127.0.0.1:55432/ledger_svc",
    });
    const url = "postgres://u:p@db/x";
    const ownerUrl = "postgres://o:p@db/x";
    expect(
      serviceConfig({
        ...options,
        env: { ...KEYS, DATABASE_URL: url, DATABASE_OWNER_URL: ownerUrl },
      }),
    ).toMatchObject({ databaseUrl: url, migrationUrl: ownerUrl });
  });

  it("never quietly migrates as the service's role when the owner is missing", () => {
    const options = { ...base, separateOwner: true };
    expect(() => serviceConfig({ ...options, env: { PG_PASSWORD_LEDGER_SVC: "app" } })).toThrow(
      /PG_PASSWORD_LEDGER_SVC_OWNER/,
    );
    const production = { NODE_ENV: "production", DATABASE_URL: "x", KAFKA_BROKERS: "k:1" };
    expect(() => serviceConfig({ ...options, env: production })).toThrow(/DATABASE_OWNER_URL/);
  });

  it("names a missing or bad variable without printing its value", () => {
    expect(() => serviceConfig({ ...base, env: {} })).toThrow(/PG_PASSWORD_LEDGER_SVC/);
    const bad = { PORT: "hunter2", DATABASE_URL: "postgres://u:p@db/x" };
    expect(() => serviceConfig({ ...base, env: bad })).toThrow(/PORT/);
    expect(() => serviceConfig({ ...base, env: bad })).not.toThrow(/hunter2/);
  });
});

describe("service tokens from the environment", () => {
  it("are made with the service's own key, and accepted by the one they are for", async () => {
    const key = generateServiceKey();
    const { issuer } = await createTestAuth();
    const authenticate = authenticatorFor(
      serviceConfig({
        ...base,
        env: {
          PG_PASSWORD_LEDGER_SVC: "x",
          AUTH_ISSUER: issuer,
          SERVICE_PUBLIC_KEYS: formatPublicKeys([["payout-svc", key]]),
        },
      }),
    );
    for (const env of [
      { SERVICE_PRIVATE_KEY_PAYOUT_SVC: key },
      { NODE_ENV: "production", SERVICE_PRIVATE_KEY: key },
    ]) {
      const token = await serviceTokens("payout-svc", env).for("ledger-svc");
      expect(await authenticate(token)).toEqual({ type: "service", id: "payout-svc" });
    }
  });

  it("need the key, and name the variable when it is missing", () => {
    expect(() => serviceTokens("payout-svc", {})).toThrow(/SERVICE_PRIVATE_KEY_PAYOUT_SVC/);
  });
});
