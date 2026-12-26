import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KAFKA_USERS } from "./lib/broker-access.ts";
import {
  databaseName,
  fillMissingSecrets,
  ownerEntry,
  parseDatabaseList,
  parseDatabases,
  parseEnv,
  passwordVariable,
  requiredLocalSecrets,
  serviceKeyVariable,
} from "./lib/local-env.ts";

const root = join(import.meta.dirname, "..");
const databaseText = readFileSync(join(root, "infra/postgres/databases.txt"), "utf8");
const databases = parseDatabaseList(databaseText);

describe("infra/postgres/databases.txt", () => {
  it("has one database per service in CLAUDE.md §3, plus Keycloak", () => {
    expect(databases).toEqual([
      "api-gateway",
      "donation-svc",
      "ledger-svc",
      "risk-svc",
      "payout-svc",
      "registry-svc",
      "vault-svc",
      "recon-svc",
      "audit-svc",
      "notify-svc",
      "insights-svc",
      "rail-simulator",
      "signin-svc",
      "keycloak",
    ]);
  });

  it("gives append-only databases a separate owner, so the service cannot lift its own rules", () => {
    const separate = parseDatabases(databaseText).filter((entry) => entry.separateOwner);
    expect(separate.map((entry) => entry.name)).toEqual(["ledger-svc", "audit-svc"]);
    expect(passwordVariable(ownerEntry("ledger-svc"))).toBe("PG_PASSWORD_LEDGER_SVC_OWNER");
  });

  it("refuses a flag it does not know", () => {
    expect(() => parseDatabases("ledger-svc owner")).toThrow(/cannot read/);
  });

  it("names roles and password variables consistently", () => {
    expect(databaseName("ledger-svc")).toBe("ledger_svc");
    expect(passwordVariable("rail-simulator")).toBe("PG_PASSWORD_RAIL_SIMULATOR");
  });

  it("gives every database password to the postgres container in docker-compose.yml", () => {
    const compose = readFileSync(join(root, "infra/docker-compose.yml"), "utf8");
    const names = requiredLocalSecrets(parseDatabases(databaseText), KAFKA_USERS).filter((name) =>
      name.startsWith("PG_PASSWORD_"),
    );
    expect(names.length).toBeGreaterThan(databases.length);
    for (const name of names) {
      expect(compose).toContain(`${name}: \${${name}:?`);
    }
  });

  it("lists every service's signing key, empty, in .env.example", () => {
    const example = parseEnv(readFileSync(join(root, ".env.example"), "utf8"));
    for (const name of databases.filter((entry) => entry !== "keycloak")) {
      expect(example.get(serviceKeyVariable(name)), name).toBe("");
    }
  });

  it("lists every generated secret, empty, in .env.example", () => {
    const example = parseEnv(readFileSync(join(root, ".env.example"), "utf8"));
    for (const name of requiredLocalSecrets(parseDatabases(databaseText), KAFKA_USERS)) {
      expect(example.get(name), name).toBe("");
    }
  });
});

describe("fillMissingSecrets", () => {
  let counter = 0;
  const generate = () => `generated${String(++counter)}`;

  it("fills empty values in place and appends missing ones", () => {
    const { text, filled } = fillMissingSecrets(
      "# comment\nA=\nB=keep\n",
      ["A", "B", "C"],
      generate,
    );
    expect(filled).toEqual(["A", "C"]);
    expect(text).toMatch(/^# comment\nA=generated\d+\nB=keep\nC=generated\d+\n$/);
  });

  it("never changes an existing value", () => {
    const { text, filled } = fillMissingSecrets("A=one\nB=two\n", ["A", "B"], generate);
    expect(filled).toEqual([]);
    expect(text).toBe("A=one\nB=two\n");
  });

  it("is stable when run twice", () => {
    const once = fillMissingSecrets("A=\n", ["A", "B"], generate).text;
    expect(fillMissingSecrets(once, ["A", "B"], generate).text).toBe(once);
  });
});

// Where nothing is built, as in CI and in the AWS demo's image, a package of
// ours is found only with `--conditions=@uplifta/source`. On a developer's
// machine an old `dist/` hides that.
describe("scripts that run with plain node", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const commands = [
    ...Object.values(scripts),
    ...readFileSync(join(root, "infra/aws/demo/stack/start.sh"), "utf8").split("\n"),
  ];
  const plain = commands.flatMap((command) =>
    /\bnode\b/.test(command) && !command.includes("--conditions=")
      ? [...command.matchAll(/\bscripts\/[\w-]+\.ts\b/g)].map(([path]) => join(root, path))
      : [],
  );

  function packagesOf(path: string, seen = new Set<string>()): string[] {
    if (seen.has(path)) return [];
    seen.add(path);
    const imports = readFileSync(path, "utf8").matchAll(/^(?:import|\}) .*?"([^"]+)";$/gm);
    return [...imports].flatMap(([, name = ""]) => {
      if (name.startsWith("@uplifta/")) return [name];
      return name.startsWith(".") ? packagesOf(join(path, "..", name), seen) : [];
    });
  }

  it.each([...new Set(plain)])("%s needs no package of ours", (path) => {
    expect(packagesOf(path)).toEqual([]);
  });

  it("are found, the one on the AWS demo's instance among them", () => {
    expect(plain).toContain(join(root, "scripts/aws-settings.ts"));
  });
});
