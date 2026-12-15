import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseDatabaseList } from "./lib/local-env.ts";
import { prometheusTarget, servicePort, writeService } from "./lib/new-service.ts";

const root = join(import.meta.dirname, "..");
const databases = parseDatabaseList(
  readFileSync(join(root, "infra/postgres/databases.txt"), "utf8"),
);
// Git-ignored, and as deep as services/<name>, so relative paths hold.
const targetDir = join(root, "build", "new-service-test");
const options = {
  service: "notify-svc",
  databases,
  templateDir: join(root, "templates", "service"),
  targetDir,
};

const run = (...args: string[]) => {
  const result = spawnSync("npx", args, {
    cwd: root,
    encoding: "utf8",
    env: {
      // Without the outer Vitest's own variables, which confuse the inner one.
      ...Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.startsWith("VITEST") && k !== "FORCE_COLOR"),
      ),
      // Vitest colours its output on GitHub; the tests below read it as plain text.
      NO_COLOR: "1",
    },
  });
  return { status: result.status, output: result.stdout + result.stderr };
};

beforeAll(async () => {
  rmSync(targetDir, { recursive: true, force: true });
  await writeService(options);
});
afterAll(() => {
  rmSync(targetDir, { recursive: true, force: true });
});

describe("servicePort", () => {
  it("gives every service its own fixed port", () => {
    expect(servicePort("api-gateway", databases)).toBe(4000);
    expect(servicePort("ledger-svc", databases)).toBe(4002);
  });

  it("refuses a service that was never agreed (ADR-0001)", () => {
    expect(() => servicePort("refund-svc", databases)).toThrow(/ADR-0001/);
    expect(() => servicePort("keycloak", databases)).toThrow(/ADR-0001/);
    expect(() => servicePort("../evil", databases)).toThrow(/ADR-0001/);
  });
});

describe("a generated service", () => {
  it("has every placeholder filled in", () => {
    const files = readdirSync(targetDir, { recursive: true, withFileTypes: true }).filter((f) =>
      f.isFile(),
    );
    expect(files.length).toBeGreaterThan(8);
    for (const file of files) {
      const text = readFileSync(join(file.parentPath, file.name), "utf8");
      expect(text, file.name).not.toMatch(/\{\{|\}\}.*\.tmpl/);
    }
  });

  it("typechecks, lints and is formatted like the rest of the repo", { timeout: 180_000 }, () => {
    const dir = "build/new-service-test";
    for (const command of [
      ["tsc", "-p", `${dir}/tsconfig.json`],
      ["eslint", "--no-ignore", "--max-warnings=0", dir],
      ["prettier", "--check", "--ignore-path", "/dev/null", dir],
    ]) {
      const { status, output } = run(...command);
      expect(status, output).toBe(0);
    }
  });

  it("passes its own tests, against a real Postgres", { timeout: 240_000 }, () => {
    const { status, output } = run("vitest", "run", "--root", "build/new-service-test");
    expect(status, output).toBe(0);
    expect(output).toMatch(/Tests\s+3 passed/);
  });

  it("is never written over existing work", async () => {
    const file = join(targetDir, "src", "app.ts");
    writeFileSync(file, "// my routes\n");
    await expect(writeService(options)).rejects.toThrow(/already has files/);
    expect(readFileSync(file, "utf8")).toBe("// my routes\n");
  });
});

describe("Prometheus targets", () => {
  it("match the port of every service that exists", () => {
    const targets = join(root, "infra", "grafana", "targets");
    mkdirSync(targets, { recursive: true });
    for (const service of readdirSync(join(root, "services"))) {
      if (!existsSync(join(root, "services", service, "package.json"))) continue;
      expect(readFileSync(join(targets, `${service}.json`), "utf8")).toBe(
        prometheusTarget(service, servicePort(service, databases)),
      );
    }
  });
});
