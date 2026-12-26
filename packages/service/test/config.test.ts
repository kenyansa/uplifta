import { describe, expect, it, vi } from "vitest";
import { formatPublicKeys, generateServiceKey } from "@uplifta/auth";
import { authenticatorFor, serviceConfig, serviceTokens } from "../src/index.ts";
import { iamSignIn } from "../src/msk.ts";

const base = { service: "ledger-svc", port: 4002 } as const;
const KEYS = { SERVICE_PUBLIC_KEYS: "payout-svc:abc" };
const LOCAL = { ...KEYS, KAFKA_PASSWORD_LEDGER_SVC: "k" };

describe("serviceConfig", () => {
  it("defaults to the local stack, with the service's own role and database", () => {
    expect(serviceConfig({ ...base, env: { ...LOCAL, PG_PASSWORD_LEDGER_SVC: "p@ss/1" } })).toEqual(
      {
        service: "ledger-svc",
        version: "dev",
        port: 4002,
        host: "127.0.0.1",
        databaseUrl: "postgres://ledger_svc:p%40ss%2F1@127.0.0.1:55432/ledger_svc",
        migrationUrl: "postgres://ledger_svc:p%40ss%2F1@127.0.0.1:55432/ledger_svc",
        kafka: {
          brokers: ["127.0.0.1:19092"],
          sasl: { mechanism: "SCRAM-SHA-256", username: "ledger-svc", password: "k" },
        },
        servicePublicKeys: "payout-svc:abc",
      },
    );
  });

  it("takes everything from the environment when set", () => {
    const env = {
      NODE_ENV: "production",
      PORT: "8080",
      SERVICE_VERSION: "abc123",
      DATABASE_URL: "postgres://u:p@db/x",
      KAFKA_BROKERS: "k1:9092, k2:9092",
      KAFKA_PASSWORD: "secret",
      ...KEYS,
    };
    expect(serviceConfig({ ...base, env })).toEqual({
      service: "ledger-svc",
      version: "abc123",
      port: 8080,
      host: "0.0.0.0",
      databaseUrl: "postgres://u:p@db/x",
      migrationUrl: "postgres://u:p@db/x",
      kafka: {
        brokers: ["k1:9092", "k2:9092"],
        sasl: { mechanism: "SCRAM-SHA-256", username: "ledger-svc", password: "secret" },
      },
      servicePublicKeys: "payout-svc:abc",
    });
  });

  it("in production refuses to fall back to local defaults", () => {
    expect(() => serviceConfig({ ...base, env: { NODE_ENV: "production" } })).toThrow(
      /DATABASE_URL.*KAFKA_BROKERS.*SERVICE_PUBLIC_KEYS/s,
    );
  });

  it("migrates as the owner role when the database has a separate owner", () => {
    const options = { ...base, separateOwner: true };
    const local = { ...LOCAL, PG_PASSWORD_LEDGER_SVC: "app", PG_PASSWORD_LEDGER_SVC_OWNER: "own" };
    expect(serviceConfig({ ...options, env: local })).toMatchObject({
      databaseUrl: "postgres://ledger_svc:app@127.0.0.1:55432/ledger_svc",
      migrationUrl: "postgres://ledger_svc_owner:own@127.0.0.1:55432/ledger_svc",
    });
    const url = "postgres://u:p@db/x";
    const ownerUrl = "postgres://o:p@db/x";
    expect(
      serviceConfig({
        ...options,
        env: { ...LOCAL, DATABASE_URL: url, DATABASE_OWNER_URL: ownerUrl },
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

  describe("signing in to Kafka", () => {
    const production = {
      ...KEYS,
      NODE_ENV: "production",
      DATABASE_URL: "postgres://u:p@db/x",
      KAFKA_BROKERS: "k:9098",
    };

    it("is not left out: neither in production nor on the local stack", () => {
      expect(() => serviceConfig({ ...base, env: production })).toThrow(/KAFKA_PASSWORD/);
      const local = { ...KEYS, PG_PASSWORD_LEDGER_SVC: "x" };
      expect(() => serviceConfig({ ...base, env: local })).toThrow(/KAFKA_PASSWORD_LEDGER_SVC/);
    });

    it("on MSK is with the task's role, over TLS, and without a password", () => {
      const iam = { ...production, KAFKA_SIGN_IN: "iam" };
      expect(() => serviceConfig({ ...base, env: iam })).toThrow(/AWS_REGION/);
      const { kafka } = serviceConfig({ ...base, env: { ...iam, AWS_REGION: "eu-west-1" } });
      expect(kafka).toMatchObject({ brokers: ["k:9098"], sasl: { mechanism: "OAUTHBEARER" } });
      expect(kafka.tls).toBeDefined();
      expect(JSON.stringify(kafka)).not.toContain("password");
    });

    it("on MSK sends a token signed for the region, made anew each time", async () => {
      vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE");
      vi.stubEnv("AWS_SECRET_ACCESS_KEY", "not-a-real-key");
      try {
        const { sasl } = iamSignIn("eu-west-1");
        if (sasl?.mechanism !== "OAUTHBEARER") throw new Error("another mechanism");
        const url = Buffer.from(await sasl.token(), "base64url").toString();
        expect(url).toContain("https://kafka.eu-west-1.amazonaws.com");
        expect(url).toContain("Action=kafka-cluster%3AConnect");
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("is not asked of a service that has no business there", () => {
      const env = { ...KEYS, NODE_ENV: "production", DATABASE_URL: "postgres://u:p@db/x" };
      expect(() => serviceConfig({ service: "api-gateway", port: 1, env })).not.toThrow();
    });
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
    const authenticate = authenticatorFor(
      serviceConfig({
        ...base,
        env: {
          PG_PASSWORD_LEDGER_SVC: "x",
          KAFKA_PASSWORD_LEDGER_SVC: "x",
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
