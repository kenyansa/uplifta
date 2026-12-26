// What runs on the AWS demo's instance (PLAN 5.2): its Compose file, its settings
// and how files are uploaded. `infra/aws/demo/README.md` says how it is started.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NEEDED_SECRETS, SHARED_SECRETS, settingsFrom, upload } from "./lib/aws-demo.ts";
import { KAFKA_USERS } from "./lib/broker-access.ts";
import { renderRealm } from "./lib/keycloak.ts";
import { parseDatabases, parseEnv, requiredLocalSecrets } from "./lib/local-env.ts";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const stack = "infra/aws/demo/stack";
const known = [...parseEnv(read(".env.example")).keys()];
const serviceNames = readdirSync(join(root, "services")).sort();

interface Service {
  environment?: Record<string, string>;
  command?: string[];
  network_mode?: string;
  ports?: { host_ip?: string }[];
}
// Each variable's value is its own name, so that a mix-up shows.
const { services } = JSON.parse(
  execFileSync(
    "docker",
    [
      ...["compose", "--env-file", "/dev/null", "-f", "infra/docker-compose.yml"],
      ...["-f", `${stack}/compose.yml`, "--profile", "services", "config", "--format", "json"],
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env["PATH"], ...Object.fromEntries(known.map((name) => [name, name])) },
    },
  ),
) as { services: Record<string, Service> };
const variablesOf = (name: string) => services[name]?.environment ?? {};

/** Every setting in .env.example that a service's code names. */
function namedBy(service: string): string[] {
  const dir = join(root, "services", service, "src");
  const code = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => readFileSync(join(dir, file), "utf8"))
    .join("\n");
  return known.filter((name) => code.includes(`"${name}"`));
}

describe("the instance's Compose file", () => {
  it("runs every service, and nothing that only watches them", () => {
    expect(Object.keys(services)).toEqual(expect.arrayContaining([...serviceNames, "caddy"]));
    expect(services).not.toHaveProperty("grafana");
  });

  it.each(serviceNames)("gives %s what its code reads, under the same name", (name) => {
    const given = variablesOf(name);
    // The directory is for a developer's machine: here anchors go to S3.
    const read = namedBy(name).filter((setting) => setting !== "AUDIT_ANCHOR_DIR");
    // These have a local value that is right here as well.
    const local = new Set([
      "NODE_ENV",
      "SMTP_URL",
      "EMAIL_FROM",
      "VAULT_ADDR",
      "RAIL_CALLBACK_BASE_URL",
    ]);
    expect(Object.keys(given)).toEqual(
      expect.arrayContaining(read.filter((setting) => !local.has(setting))),
    );
    for (const setting of known.filter((setting) => setting in given && setting !== "LOG_LEVEL")) {
      expect(given[setting]).toBe(setting);
    }
  });

  it.each(serviceNames)("gives %s nobody else's key or password", (name) => {
    const own = name.replaceAll("-", "_").toUpperCase();
    const personal = Object.keys(variablesOf(name)).filter((variable) =>
      /^(PG_PASSWORD|KAFKA_PASSWORD|RABBITMQ_PASSWORD|SERVICE_PRIVATE_KEY)_/.test(variable),
    );
    const allowed = [
      `PG_PASSWORD_${own}`,
      `PG_PASSWORD_${own}_OWNER`,
      `KAFKA_PASSWORD_${own}`,
      `RABBITMQ_PASSWORD_${own}`,
      `SERVICE_PRIVATE_KEY_${own}`,
    ];
    expect(personal.length).toBeGreaterThan(1);
    expect(personal.filter((variable) => !allowed.includes(variable))).toEqual([]);
  });

  it("lets only the vault's own service use Vault", () => {
    const users = Object.keys(services).filter(
      (name) => "VAULT_TOKEN_VAULT_SVC" in variablesOf(name),
    );
    expect(users).toEqual(["vault-svc"]);
  });

  it("opens nothing to the outside but Caddy", () => {
    const open = Object.values(services).flatMap(({ ports = [] }) =>
      ports.filter(({ host_ip }) => host_ip !== "127.0.0.1"),
    );
    expect(open).toEqual([]);
  });
});

describe("the instance's settings", () => {
  const config: [string, string][] = Object.entries({
    "connect-url": "https://c.example",
    "admin-url": "https://a.example",
    "field-url": "https://f.example",
    "auth-url": "https://s.example",
    "anchor-bucket": "anchors",
    release: "abc",
  }).map(([name, value]) => [`/uplifta/demo/config/${name}`, value]);

  it("come from what Terraform wrote down, and from the shared secrets", () => {
    const secret: [string, string] = ["/uplifta/demo/secret/PAYPAL_CLIENT_ID", "id"];
    expect(settingsFrom([...config, secret], "i-1")).toMatchObject({
      PAYPAL_CLIENT_ID: "id",
      AUTH_ISSUER: "https://s.example/realms/uplifta",
      CORS_ORIGINS: "https://c.example,https://a.example,https://f.example",
      AUDIT_ANCHOR_BUCKET: "anchors",
      AUDIT_ANCHOR_PREFIX: "i-1",
    });
  });

  it("refuse a secret that is not shared, and name what is missing", () => {
    const root: [string, string] = ["/uplifta/demo/secret/VAULT_ROOT_TOKEN", "x"];
    expect(() => settingsFrom([...config, root], "i-1")).toThrow("Unknown parameter");
    expect(() => settingsFrom(config.slice(1), "i-1")).toThrow("connect-url");
  });

  it("share none of the secrets that the instance makes, but the demo users' own", () => {
    const made = new Set(
      requiredLocalSecrets(parseDatabases(read("infra/postgres/databases.txt")), KAFKA_USERS),
    );
    expect(SHARED_SECRETS.filter((name) => made.has(name))).toEqual([
      "DEMO_USER_PASSWORD",
      "DEMO_USER_OTP_SECRET",
    ]);
    expect(known).toEqual(expect.arrayContaining([...SHARED_SECRETS]));
    expect(SHARED_SECRETS).toEqual(expect.arrayContaining([...NEEDED_SECRETS]));
  });

  it("reach .env from the two lists that the AWS command line prints", () => {
    const list = (entries: unknown) => JSON.stringify(entries, null, 4);
    const input = `${list(config)}\n${list([["/uplifta/demo/secret/PAYPAL_CLIENT_ID", "it's=[1]"]])}\n`;
    const file = join(process.env["TMPDIR"] ?? "/tmp", `aws-settings-${String(process.pid)}.env`);
    execFileSync("sh", ["-c", `printf 'KEPT=1\\nCONNECT_URL=\\n' > "$1"`, "sh", file]);
    try {
      execFileSync("node", ["scripts/aws-settings.ts", file, "i-1"], { cwd: root, input });
      const env = parseEnv(readFileSync(file, "utf8"));
      expect(env.get("KEPT")).toBe("1");
      expect(env.get("CONNECT_URL")).toBe("https://c.example");
      expect(env.get("PAYPAL_CLIENT_ID")).toBe("it's=[1]");
    } finally {
      execFileSync("rm", ["-f", file]);
    }
  });
});

describe("the realm", () => {
  const file = read("infra/keycloak/uplifta-realm.json");
  const secrets = { password: "p", otpSecret: "o" };

  it("sends people to the apps on AWS, and nowhere on this machine", () => {
    const apps = {
      connect: "https://c.example",
      admin: "https://a.example",
      field: "https://f.example",
    };
    const realm = JSON.stringify(renderRealm(file, secrets, apps));
    expect(realm).toContain("https://a.example/auth/callback");
    expect(realm).not.toContain("localhost");
  });

  it("is unchanged where no address is given", () => {
    const none = { connect: "", admin: "", field: "" };
    expect(renderRealm(file, secrets, none)).toEqual(renderRealm(file, secrets));
  });
});

describe("uploads", () => {
  it("keep the page and the worker aside until the demo is awake", () => {
    expect(upload("index.html").key).toBe("app.html");
    expect(upload("sw.js").key).toBe("app-sw.js");
  });

  it("let browsers keep only files whose name changes with what is in them", () => {
    expect(upload("assets/index-1a2b.js").cache).toContain("immutable");
    expect(upload("app.webmanifest").cache).toBe("no-cache");
  });

  it("refuse a file whose type is not known", () => {
    expect(() => upload("notes.docx")).toThrow("notes.docx");
  });
});
