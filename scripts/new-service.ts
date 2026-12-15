// npm run new:service -- <name>
//
// Creates services/<name> from templates/service, registers it with
// Prometheus, and installs its workspace links.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDatabaseList } from "./lib/local-env.ts";
import { prometheusTarget, servicePort, writeService } from "./lib/new-service.ts";

const root = join(import.meta.dirname, "..");
const [service, ...extra] = process.argv.slice(2);

try {
  if (service === undefined || extra.length > 0) {
    throw new Error("usage: npm run new:service -- <name>   (e.g. ledger-svc)");
  }
  const databases = parseDatabaseList(
    readFileSync(join(root, "infra", "postgres", "databases.txt"), "utf8"),
  );
  const port = servicePort(service, databases);
  const files = await writeService({
    service,
    databases,
    templateDir: join(root, "templates", "service"),
    targetDir: join(root, "services", service),
  });
  const targets = join(root, "infra", "grafana", "targets");
  mkdirSync(targets, { recursive: true });
  writeFileSync(join(targets, `${service}.json`), prometheusTarget(service, port));

  process.stdout.write(`Created services/${service} (port ${String(port)}):\n`);
  for (const file of files) process.stdout.write(`  ${file}\n`);

  // npm 12 can skip a new workspace's links on the first install.
  for (let attempt = 0; attempt < 2; attempt++) {
    const install = spawnSync("npm", ["install", "--no-audit", "--no-fund"], {
      cwd: root,
      stdio: "inherit",
    });
    if (install.status !== 0) throw new Error("npm install failed");
  }
  process.stdout.write(
    `\nNext:\n  npm test -- --project ${service}\n  npm run dev -w @uplifta/${service}\n`,
  );
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
