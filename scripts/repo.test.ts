// Repository rules from CLAUDE.md that a reviewer could easily miss.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

const rootPackage = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  engines?: { node?: string };
  packageManager?: string;
};

function isGitIgnored(path: string): boolean {
  try {
    execFileSync("git", ["check-ignore", "--quiet", "--no-index", path], { cwd: root });
    return true;
  } catch {
    return false;
  }
}

describe("package manager (D15)", () => {
  it("uses npm with a committed package-lock.json", () => {
    expect(rootPackage.packageManager).toMatch(/^npm@/);
    expect(existsSync(join(root, "package-lock.json"))).toBe(true);
  });

  it("has no pnpm or yarn lockfiles", () => {
    expect(existsSync(join(root, "pnpm-lock.yaml"))).toBe(false);
    expect(existsSync(join(root, "yarn.lock"))).toBe(false);
  });
});

describe("node version (D14)", () => {
  it("pins Node 24 in .nvmrc and engines", () => {
    expect(readFileSync(join(root, ".nvmrc"), "utf8").trim()).toBe("24");
    expect(rootPackage.engines?.node).toBe(">=24 <25");
  });
});

describe("secrets stay out of git (spec 5.4, 18.1)", () => {
  it.each([".env", ".env.local", "services/ledger-svc/.env", "key.pem", "infra/aws/x.tfstate"])(
    "ignores %s",
    (path) => {
      expect(isGitIgnored(path)).toBe(true);
    },
  );

  it("tracks .env.example", () => {
    expect(isGitIgnored(".env.example")).toBe(false);
  });

  it("ships .env.example with no secret values filled in", () => {
    const filled = readFileSync(join(root, ".env.example"), "utf8")
      .split("\n")
      .filter((line) => /^[A-Z0-9_]*(KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*=./.test(line));
    expect(filled).toEqual([]);
  });
});
