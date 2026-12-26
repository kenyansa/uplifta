// The `production-shape` profile against the code: it is not applied, so a
// setting, a caller or a right that it lacks would show nowhere else.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { SERVICE_NAMES, STAFF_ROLES } from "@uplifta/auth";
import { describe, expect, it } from "vitest";
import { ROUTES } from "../services/api-gateway/src/routes.ts";
import { kafkaAccess } from "./lib/kafka-access.ts";
import { parseEnv } from "./lib/local-env.ts";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const profile = "infra/aws/production-shape";
const services = read(`${profile}/services.tf`);

const list = (text: string) => [...text.matchAll(/"([^"]+)"/g)].map(([, name = ""]) => name);
/** One service's lines in services.tf. */
function blockOf(service: string) {
  const block = new RegExp(`^ {4}${service} = \\{\\n([\\s\\S]*?)^ {4}\\}`, "m").exec(services)?.[1];
  if (block === undefined) throw new Error(`services.tf has no ${service}`);
  const part = (name: string) =>
    new RegExp(`^ {6}${name}\\s+= \\[([\\s\\S]*?)\\]$`, "m").exec(block)?.[1] ?? "";
  const settings = /^ {6}settings\s+= \{([\s\S]*?)(?:^ {6}\}| \}$)/m.exec(block)?.[1] ?? "";
  return {
    calls: list(part("calls")),
    secrets: list(part("secrets")),
    settings: [...settings.matchAll(/\b([A-Z][A-Z0-9_]+)\s+= /g)].map(([, name = ""]) => name),
  };
}
const codeOf = (service: string) => {
  const dir = join(root, "services", service, "src");
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .map((file) => readFileSync(join(dir, file), "utf8"))
    .join("\n");
};
const urlName = (service: string) => `${service.replaceAll("-", "_").toUpperCase()}_URL`;
const known = [...parseEnv(read(".env.example")).keys(), "RABBITMQ_URL", "REDIS_URL"];

describe("production-shape", () => {
  it("runs every service, on the port that it has everywhere", () => {
    const ports = /^ {2}ports = \{([\s\S]*?)^ {2}\}/m.exec(services)?.[1] ?? "";
    expect(
      Object.fromEntries(
        [...ports.matchAll(/([\w-]+)\s+= (\d+)/g)].map(([, name = "", port]) => [
          name,
          Number(port),
        ]),
      ),
    ).toEqual(Object.fromEntries(SERVICE_NAMES.map((name, n) => [name, 4000 + n])));
  });

  it("has the Kafka rights of the table (`npm run aws:kafka-access`)", () => {
    expect(JSON.parse(read(`${profile}/kafka-access.json`))).toEqual(kafkaAccess());
  });

  it("lets the gateway reach the services that its routes lead to, and no other", () => {
    const behind = [...new Set(ROUTES.map(({ service }) => service))].sort();
    expect(blockOf("api-gateway").calls.sort()).toEqual(behind);
  });

  it.each(SERVICE_NAMES.filter((name) => name !== "api-gateway"))(
    "lets %s reach whom its code calls, and no other",
    (name) => {
      const code = codeOf(name);
      const called = SERVICE_NAMES.filter((other) => code.includes(`"${urlName(other)}"`));
      // The simulator calls payout-svc back, at an address that it is given.
      if (name === "rail-simulator") called.push("payout-svc");
      expect(blockOf(name).calls.sort()).toEqual(called.sort());
    },
  );

  it.each(SERVICE_NAMES)("gives %s every setting that its code reads", (name) => {
    const { settings, secrets } = blockOf(name);
    const given = new Set([
      ...settings,
      ...secrets,
      ...["NODE_ENV", "LOG_LEVEL", "DATABASE_URL", "SERVICE_PUBLIC_KEYS", "SERVICE_PRIVATE_KEY"],
      ...(/uses_redis = \[([^\]]*)\]/.exec(services)?.[1]?.includes(`"${name}"`) === true
        ? ["REDIS_URL"]
        : []),
    ]);
    const elsewhere = new Set([
      // Parts of an address on a developer's machine. Here the address is given.
      "REDIS_PASSWORD",
      "RABBITMQ_PASSWORD_PAYOUT_SVC",
      // Here anchors go to S3.
      "AUDIT_ANCHOR_DIR",
      // vault-svc knows only HashiCorp's Vault so far, and cannot start here: README.md.
      ...(name === "vault-svc" ? ["VAULT_ADDR", "VAULT_TOKEN_VAULT_SVC"] : []),
    ]);
    const code = codeOf(name);
    const read = known.filter((setting) => code.includes(`"${setting}"`));
    expect(read.filter((setting) => !given.has(setting) && !elsewhere.has(setting))).toEqual([]);
  });

  it("knows the roles of staff", () => {
    const roles = /staff_roles = \[([\s\S]*?)\]/.exec(read(`${profile}/staff.tf`))?.[1] ?? "";
    expect(list(roles)).toEqual([...STAFF_ROLES]);
  });
});
