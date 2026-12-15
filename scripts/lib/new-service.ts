// Creates a service from templates/service (PLAN 0.8).
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import * as prettier from "prettier";
import { databaseName } from "./local-env.ts";

const FIRST_PORT = 4000;

/** Not ours: it has a database in the local stack but is not a service we write. */
const THIRD_PARTY = new Set(["keycloak"]);

/**
 * A service's port, from its place in infra/postgres/databases.txt, so every
 * service can run at once. New entries go at the end: ports never move.
 */
export function servicePort(service: string, databases: readonly string[]): number {
  const index = databases.indexOf(service);
  if (index === -1 || THIRD_PARTY.has(service)) {
    throw new Error(
      `"${service}" is not a service in infra/postgres/databases.txt. Services are split only on ` +
        "trust or failure boundaries (ADR-0001): agree a new one first, then add it there.",
    );
  }
  return FIRST_PORT + index;
}

export interface NewServiceOptions {
  service: string;
  databases: readonly string[];
  templateDir: string;
  /** Where to write it: services/<service>. */
  targetDir: string;
}

/** Writes the service's files. Refuses a directory that already holds work. */
export async function writeService(options: NewServiceOptions): Promise<string[]> {
  const { service, targetDir, templateDir } = options;
  const values: Record<string, string> = {
    service,
    database: databaseName(service),
    port: String(servicePort(service, options.databases)),
  };
  if (existsSync(targetDir) && readdirSync(targetDir).some((name) => name !== ".gitkeep")) {
    throw new Error(`${targetDir} already has files in it; nothing was written.`);
  }

  const written: string[] = [];
  for (const entry of readdirSync(templateDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const source = join(entry.parentPath, entry.name);
    const target = join(targetDir, relative(templateDir, source).replace(/\.tmpl$/, ""));
    const filled = readFileSync(source, "utf8").replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
      const value = values[key];
      if (value === undefined) throw new Error(`Unknown placeholder {{${key}}} in ${source}`);
      return value;
    });
    // Line widths depend on the name's length, so format after filling in.
    const { inferredParser } = await prettier.getFileInfo(target, { withNodeModules: false });
    const text =
      inferredParser === null
        ? filled
        : await prettier.format(filled, {
            ...(await prettier.resolveConfig(target, { editorconfig: true })),
            filepath: target,
          });
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    written.push(relative(targetDir, target));
  }
  rmSync(join(targetDir, ".gitkeep"), { force: true });
  return written.sort();
}

/** The Prometheus target file for a service running on the host. */
export function prometheusTarget(service: string, port: number): string {
  return `${JSON.stringify(
    [{ targets: [`host.docker.internal:${String(port)}`], labels: { job: service } }],
    null,
    2,
  )}\n`;
}
