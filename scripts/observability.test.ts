// PLAN 4.5 (§13.1, D48): the alert rules, their tests, Alertmanager's and
// Prometheus's configuration, and every dashboard query, checked by the tools
// that will run them. Each alert has a test and a runbook.
import {
  chmodSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALERTMANAGER_IMAGE, PROMETHEUS_IMAGE, runTool } from "@uplifta/test-utils";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const grafana = join(import.meta.dirname, "..", "infra", "grafana");
const read = (...path: string[]) => readFileSync(join(...path), "utf8");
const alerts = read(grafana, "alerts.yml");
const names = [...alerts.matchAll(/^ {6}- alert: (\w+)$/gm)].map(([, name]) => name ?? "");
const runbook = read(import.meta.dirname, "..", "docs", "runbooks", "alerts.md");

interface Panel {
  id: number;
  title: string;
  targets: { expr: string; datasource: { uid: string } }[];
}
interface Dashboard {
  uid: string;
  panels: Panel[];
}
const dashboards = readdirSync(join(grafana, "dashboards"))
  .filter((name) => name.endsWith(".json"))
  .map((name) => ({ name, dashboard: JSON.parse(read(grafana, "dashboards", name)) as Dashboard }));
/** A panel's query as Prometheus gets it: Grafana puts in the variables first. */
const asQueried = (expr: string) => expr.replaceAll("$rail", ".+");

/** A folder for promtool, with Prometheus's configuration pointing into it. */
let work: string;
beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "observability-"));
  // The tools run as nobody.
  chmodSync(work, 0o755);
  cpSync(grafana, work, { recursive: true });
  writeFileSync(
    join(work, "prometheus.yml"),
    read(grafana, "prometheus.yml").replaceAll("/etc/prometheus/", "/work/"),
  );
  // Every panel's query, as a recording rule: promtool parses each.
  const rules = dashboards.flatMap(({ dashboard }) =>
    dashboard.panels.flatMap((panel) =>
      panel.targets.map(
        ({ expr }, n) =>
          `      - record: ${dashboard.uid.replaceAll("-", "_")}_${String(panel.id)}_${String(n)}\n        expr: ${JSON.stringify(asQueried(expr))}`,
      ),
    ),
  );
  writeFileSync(
    join(work, "panels.yml"),
    `groups:\n  - name: panels\n    rules:\n${rules.join("\n")}\n`,
  );
});
afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

const promtool = (...args: string[]) => runTool(PROMETHEUS_IMAGE, "promtool", args, work);

// Each runs a container, which may first have to be pulled.
const TOOLS = { timeout: 180_000 };

describe("alerts", TOOLS, () => {
  it("are rules Prometheus takes", async () => {
    const { code, output } = await promtool("check", "rules", "alerts.yml");
    expect(output).toContain(`SUCCESS: ${String(names.length)} rules found`);
    expect(code, output).toBe(0);
  });

  it("pass their unit tests", async () => {
    const { code, output } = await promtool("test", "rules", "alerts.test.yml");
    expect(code, output).toBe(0);
  });

  it("each have a test, a runbook and a severity", () => {
    const tests = read(grafana, "alerts.test.yml");
    expect(names.length).toBeGreaterThan(15);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(tests, name).toContain(`alertname: ${name}\n`);
      expect(runbook, name).toContain(`\n## ${name}\n`);
      expect(alerts, name).toContain(`runbook: docs/runbooks/alerts.md#${name.toLowerCase()}\n`);
    }
    expect([...alerts.matchAll(/severity: (\w+)/g)].map(([, s]) => s)).toEqual(
      names.map((name) =>
        ["LedgerBooksWrong", "AuditChainBroken", "NightlyCheckLate", "DoublePayment"].includes(name)
          ? "critical"
          : "warning",
      ),
    );
  });

  it("reach Mailpit, as Alertmanager is set up", async () => {
    const { code, output } = await runTool(
      ALERTMANAGER_IMAGE,
      "amtool",
      ["check-config", "alertmanager.yml"],
      work,
    );
    expect(code, output).toBe(0);
    expect(read(grafana, "alertmanager.yml")).toContain("smtp_smarthost: mailpit:1025");
  });

  it("are loaded by Prometheus, which sends them to Alertmanager", async () => {
    const { code, output } = await promtool("check", "config", "prometheus.yml");
    expect(code, output).toBe(0);
    const config = read(grafana, "prometheus.yml");
    expect(config).toContain("rule_files: [/etc/prometheus/alerts.yml]");
    expect(config).toContain('targets: ["alertmanager:9093"]');
    expect(read(grafana, "..", "docker-compose.yml")).toContain(
      "./grafana/alerts.yml:/etc/prometheus/alerts.yml:ro",
    );
  });
});

describe("dashboards", TOOLS, () => {
  it("have queries Prometheus can run", async () => {
    const { code, output } = await promtool("check", "rules", "panels.yml");
    expect(code, output).toBe(0);
  });

  it("are the four of §13.1, each with its own uid and panel ids", () => {
    expect(dashboards.map(({ dashboard }) => dashboard.uid).sort()).toEqual([
      "uplifta-payouts",
      "uplifta-queues",
      "uplifta-reconciliation",
      "uplifta-services",
    ]);
    for (const { name, dashboard } of dashboards) {
      const ids = dashboard.panels.map(({ id }) => id);
      expect(new Set(ids).size, name).toBe(ids.length);
      for (const panel of dashboard.panels) {
        expect(panel.targets.length, `${name}: ${panel.title}`).toBeGreaterThan(0);
        for (const { datasource } of panel.targets) expect(datasource.uid).toBe("prometheus");
      }
    }
  });

  it("use the brand's colours only (§11)", () => {
    const brand = ["#123C35", "#D7F36A", "#F5F6F0", "#347D69", "#F0A65A", "#B42318"];
    for (const { name } of dashboards) {
      const used = new Set(read(grafana, "dashboards", name).match(/#[0-9A-Fa-f]{6}\b/g) ?? []);
      expect(
        [...used].filter((colour) => !brand.includes(colour.toUpperCase())),
        name,
      ).toEqual([]);
    }
  });

  it("are provisioned into Grafana from where they are", () => {
    expect(read(grafana, "provisioning", "dashboards", "dashboards.yaml")).toContain(
      "path: /var/lib/grafana/dashboards",
    );
    expect(read(grafana, "..", "docker-compose.yml")).toContain(
      "./grafana/dashboards:/var/lib/grafana/dashboards:ro",
    );
  });
});
