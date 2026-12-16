import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Every Vitest project: this folder's own tests, then each workspace that has some. */
export function testProjects(root: string): string[] {
  const workspaces = ["packages", "services", "apps"].flatMap((group) =>
    readdirSync(join(root, group))
      .filter((name) => existsSync(join(root, group, name, "vitest.config.ts")))
      .sort(),
  );
  return ["repo", ...workspaces];
}
