// A Prometheus of a test's own, with the stack's alert rules, scraping
// whatever the test runs (§13.1, D49). Everything is reached through the host:
// services listen there, and containers' ports are mapped there.
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GenericContainer, Wait } from "testcontainers";
import { PROMETHEUS_IMAGE } from "./images.ts";

/** A job to scrape: where, from the host, and how. */
export interface ScrapeTarget {
  job: string;
  /** host:port, as the test sees it; `localhost` and 127.0.0.1 become the host. */
  address: string;
  path?: string;
  params?: Record<string, string[]>;
}

export interface Sample {
  metric: Record<string, string>;
  values: [number, string][];
}

export interface TestPrometheus {
  url: string;
  /** Series and their values from `from` until now, every `stepS` seconds. */
  queryRange(expr: string, from: Date, stepS?: number): Promise<Sample[]>;
  /** The alerts that fired, at any time from `from` until now, by name and labels. */
  fired(from: Date): Promise<Record<string, string>[]>;
  stop(): Promise<void>;
}

const RULES = fileURLToPath(new URL("../../../infra/grafana/alerts.yml", import.meta.url));
const fromHost = (address: string) =>
  address.replace(/^(localhost|127\.0\.0\.1)(?=:)/, "host.docker.internal");

export async function startPrometheus(
  targets: ScrapeTarget[],
  { intervalS = 2 } = {},
): Promise<TestPrometheus> {
  const folder = mkdtempSync(join(tmpdir(), "prometheus-"));
  // Prometheus runs as nobody.
  chmodSync(folder, 0o755);
  copyFileSync(RULES, join(folder, "alerts.yml"));
  const jobs = targets.map(({ job, address, path, params }) => ({
    job_name: job,
    ...(path === undefined ? {} : { metrics_path: path }),
    ...(params === undefined ? {} : { params }),
    static_configs: [{ targets: [fromHost(address)] }],
  }));
  // JSON is YAML.
  writeFileSync(
    join(folder, "prometheus.yml"),
    JSON.stringify({
      global: {
        scrape_interval: `${String(intervalS)}s`,
        evaluation_interval: `${String(intervalS)}s`,
      },
      rule_files: ["/work/alerts.yml"],
      scrape_configs: jobs,
    }),
  );
  const container = await new GenericContainer(PROMETHEUS_IMAGE)
    .withCommand(["--config.file=/work/prometheus.yml", "--storage.tsdb.path=/prometheus"])
    .withBindMounts([{ source: folder, target: "/work", mode: "ro" }])
    .withExtraHosts([{ host: "host.docker.internal", ipAddress: "host-gateway" }])
    .withExposedPorts(9090)
    .withWaitStrategy(Wait.forHttp("/-/ready", 9090))
    .start();
  const url = `http://${container.getHost()}:${String(container.getMappedPort(9090))}`;

  async function ask<T>(path: string, query: Record<string, string>): Promise<T> {
    const response = await fetch(`${url}${path}?${new URLSearchParams(query).toString()}`);
    const body = (await response.json()) as { status: string; data: T; error?: string };
    if (body.status !== "success") throw new Error(`Prometheus: ${body.error ?? "failed"}`);
    return body.data;
  }
  const queryRange = async (expr: string, from: Date, stepS = intervalS * 5) => {
    // Prometheus looks at start, start + step, and so on: its steps are laid
    // back from now, so that the last look is now, however short the range.
    const end = Date.now() / 1000;
    const steps = Math.max(1, Math.ceil((end - from.getTime() / 1000) / stepS));
    return (
      await ask<{ result: Sample[] }>("/api/v1/query_range", {
        query: expr,
        start: String(end - steps * stepS),
        end: String(end),
        step: String(stepS),
      })
    ).result;
  };

  return {
    url,
    queryRange,
    async fired(from) {
      const series = await queryRange('ALERTS{alertstate="firing"}', from, intervalS);
      return series.map(({ metric }) => {
        const { __name__: _, alertstate: __, ...labels } = metric;
        return labels;
      });
    },
    async stop() {
      await container.stop();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}
