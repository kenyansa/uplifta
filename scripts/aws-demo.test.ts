// The AWS demo profile (PLAN 5.2): its keeper, what runs in CloudFront, and that
// nothing in it bills by the hour. `terraform test` checks the rest.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createKeeper } from "../infra/aws/demo/keeper/index.mjs";

const dir = join(import.meta.dirname, "..", "infra", "aws", "demo");
const read = (name: string) => readFileSync(join(dir, name), "utf8");

describe("the keeper", () => {
  const NOW = Date.parse("2026-12-25T12:00:00Z");
  const sent: { name: string; input: object }[] = [];

  /** Remembers what it was asked, and answers with one instance. */
  const keeper = (instance: object | undefined) => {
    const send = (command: { constructor: { name: string }; input: object }) => {
      sent.push({ name: command.constructor.name, input: command.input });
      return Promise.resolve({ Reservations: [{ Instances: instance ? [instance] : [] }] });
    };
    const client = { send: send as never };
    return createKeeper({ ec2: client, s3: client, now: () => NOW });
  };
  const running = (hours: number) => ({
    State: { Name: "running" },
    LaunchTime: new Date(NOW - hours * 3_600_000),
  });
  const stops = () => sent.filter(({ name }) => name === "StopInstancesCommand");

  beforeEach(() => {
    sent.length = 0;
    vi.stubEnv("INSTANCE_ID", "i-1");
    vi.stubEnv("MAX_HOURS", "4");
    vi.stubEnv("SITES", "connect,admin,field");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("leaves an instance alone that has not run for long", async () => {
    expect(await keeper(running(3.99))({})).toBe("running");
    expect(stops()).toEqual([]);
  });

  it("stops one that has run for four hours, and only that one", async () => {
    expect(await keeper(running(4))({})).toBe("stopped");
    expect(stops()).toEqual([{ name: "StopInstancesCommand", input: { InstanceIds: ["i-1"] } }]);
  });

  it("stops one if it cannot tell how long it has run", async () => {
    expect(await keeper({ State: { Name: "running" } })({})).toBe("stopped");
  });

  it.each(["stopped", "stopping", "pending"])("does nothing to one that is %s", async (state) => {
    expect(await keeper({ ...running(9), State: { Name: state } })({})).toBe("not running");
    expect(stops()).toEqual([]);
  });

  it("fails aloud on a limit that is no number, instead of never stopping", async () => {
    vi.stubEnv("MAX_HOURS", "four");
    await expect(keeper(running(9))({})).rejects.toThrow("MAX_HOURS");
  });

  it("shows the asleep page in every app when the instance stops", async () => {
    const event = { "detail-type": "EC2 Instance State-change Notification" };
    expect(await keeper(undefined)(event)).toBe("asleep");
    expect(sent.map(({ input }) => input)).toEqual(
      ["connect", "admin", "field"].map((bucket) => ({
        Bucket: bucket,
        Key: "index.html",
        CopySource: `${bucket}/asleep.html`,
      })),
    );
  });
});

describe("what runs in CloudFront", () => {
  const run = (file: string, uri: string) =>
    runInNewContext(`${read(file)}; handler({ request: { uri } })`, { uri }) as {
      uri?: string;
      statusCode?: number;
    };

  it.each(["/", "/admin/batches", "/auth/callback", "/v1.2/page"])(
    "gives the app's page for %s",
    (uri) => {
      expect(run("edge/pages.js", uri).uri).toBe("/index.html");
    },
  );

  it.each(["/assets/app-1a2b.js", "/asleep.css", "/sw.js"])("gives the file %s", (uri) => {
    expect(run("edge/pages.js", uri).uri).toBe(uri);
  });

  it.each(["/realms/uplifta/protocol/openid-connect/auth", "/resources/abc/login.css"])(
    "lets staff sign in: %s",
    (uri) => {
      expect(run("edge/sign-in.js", uri).uri).toBe(uri);
    },
  );

  it.each([
    "/",
    "/admin/",
    "/admin/realms/uplifta/users",
    "/realms/master/protocol/openid-connect/token",
    "/realms/uplifta/../master/account",
    "/realms/uplifta/%2e%2e/master/account",
    "/realms/uplifta/..;/master/account",
    "/realms/uplifta//../../admin",
    "/metrics",
  ])("keeps the rest of Keycloak out of reach: %s", (uri) => {
    expect(run("edge/sign-in.js", uri).statusCode).toBe(404);
  });
});

describe("cost (D12)", () => {
  const files = readdirSync(dir).filter((name) => name.endsWith(".tf"));
  const kinds = files.flatMap((name) =>
    [...read(name).matchAll(/^resource "(\w+)"/gm)].map((match) => match[1] ?? ""),
  );

  it("has one instance, and nothing else that bills by the hour", () => {
    expect(kinds.filter((kind) => kind === "aws_instance")).toHaveLength(1);
    const hourly =
      /^aws_(nat_gateway|eip|e?lb|alb|db_|rds_|msk|mq_|elasticache|ecs_|eks_|vpc_endpoint|opensearch|secretsmanager)/;
    expect(kinds.filter((kind) => hourly.test(kind))).toEqual([]);
  });
});

describe("secrets", () => {
  it("are never in Terraform, whose state would keep them in the clear", () => {
    const all = readdirSync(dir)
      .filter((name) => name.endsWith(".tf"))
      .map(read)
      .join("\n");
    expect(all).not.toMatch(/SecureString|random_password|aws_iam_access_key|tls_private_key/);
  });
});
