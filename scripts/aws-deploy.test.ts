// The deploy pipeline (PLAN 5.4) as far as it goes without an AWS account:
// `aws:update` against a made-up AWS, and when CI may deploy at all.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const servers: { close: () => unknown }[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** Answers as AWS does for one instance, and remembers what it was asked. */
async function madeUpAws(state: string, commandEnds = "Success") {
  const asked: string[] = [];
  const sent: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => (body += chunk.toString()));
    request.on("end", () => {
      const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
      const target = request.headers["x-amz-target"];
      const config = {
        "instance-id": "i-0123456789abcdef0",
        release: "0123456789ab",
        ...Object.fromEntries(
          ["connect", "admin", "field", "auth"].flatMap((app) => [
            [`${app}-url`, url],
            [`${app}-bucket`, `bucket-${app}`],
          ]),
        ),
      };
      const answers: Record<string, () => object> = {
        GetParametersByPath: () => ({
          Parameters: Object.entries(config).map(([name, Value]) => ({
            Name: `/uplifta/demo/config/${name}`,
            Value,
          })),
        }),
        DescribeInstanceInformation: () => ({
          InstanceInformationList: [{ PingStatus: "Online" }],
        }),
        SendCommand: () => {
          sent.push(body);
          return { Command: { CommandId: "11111111-2222-3333-4444-555555555555" } };
        },
        GetCommandInvocation: () => ({ Status: commandEnds, StandardErrorContent: "no disk left" }),
      };
      if (typeof target === "string") {
        const action = target.replace("AmazonSSM.", "");
        asked.push(`ssm:${action}`);
        response.setHeader("content-type", "application/x-amz-json-1.1");
        response.end(JSON.stringify(answers[action]?.() ?? {}));
      } else if (body.includes("Action=")) {
        asked.push(`ec2:${new URLSearchParams(body).get("Action") ?? ""}`);
        response.setHeader("content-type", "text/xml");
        response.end(
          `<DescribeInstancesResponse><reservationSet><item><instancesSet><item><instanceState><name>${state}</name></instanceState></item></instancesSet></item></reservationSet></DescribeInstancesResponse>`,
        );
      } else if (request.method === "PUT") {
        asked.push(`s3:${String(request.headers["x-amz-copy-source"])}`);
        response.setHeader("content-type", "application/xml");
        response.end(`<CopyObjectResult><ETag>"1"</ETag></CopyObjectResult>`);
      } else {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ issuer: `${url}/realms/uplifta` }));
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, asked, sent };
}

async function update(url: string): Promise<{ code: number | null; output: string }> {
  const child = spawn(process.execPath, ["scripts/aws.ts", "update"], {
    cwd: root,
    env: {
      PATH: process.env["PATH"],
      AWS_ENDPOINT_URL: url,
      AWS_REGION: "eu-west-1",
      AWS_ACCESS_KEY_ID: "made-up",
      AWS_SECRET_ACCESS_KEY: "made-up",
      AWS_EC2_METADATA_DISABLED: "true",
    },
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, output };
}

describe("aws:update", { timeout: 60_000 }, () => {
  it("leaves a stopped instance stopped: it costs money", async () => {
    const aws = await madeUpAws("stopped");
    const { code, output } = await update(aws.url);
    expect(output).toContain("The instance is stopped. It takes 0123456789ab at its next aws:up.");
    expect(code).toBe(0);
    expect(aws.asked).toEqual(["ssm:GetParametersByPath", "ec2:DescribeInstances"]);
  });

  it("gives a running one the release, then shows the new apps", async () => {
    const aws = await madeUpAws("running");
    const { code, output } = await update(aws.url);
    expect(output).toContain("The demo runs 0123456789ab.");
    expect(code).toBe(0);
    expect(aws.sent).toHaveLength(1);
    expect(aws.sent[0]).toContain("RELEASE=0123456789ab");
    expect(aws.asked).not.toContain("ec2:StartInstances");
    expect(aws.asked.filter((name) => name.startsWith("s3:"))).toEqual([
      "s3:bucket-connect/app.html",
      "s3:bucket-admin/app.html",
      "s3:bucket-field/app.html",
      "s3:bucket-field/app-sw.js",
    ]);
    // Nothing that the pipeline's role lacks (infra/aws/demo/deploy.tf).
    const allowed = read("infra/aws/demo/deploy.tf");
    for (const action of aws.asked.filter((name) => !name.startsWith("s3:"))) {
      expect(allowed).toContain(`"${action}"`);
    }
  });

  it("fails when the stack does not start, and leaves the apps as they are", async () => {
    const aws = await madeUpAws("running", "Failed");
    const { code, output } = await update(aws.url);
    expect(code).toBe(1);
    expect(output).toContain("no disk left");
    expect(aws.asked.some((name) => name.startsWith("s3:"))).toBe(false);
  });
});

describe("the pipeline", () => {
  const workflow = read(".github/workflows/ci.yml");
  const jobs = new Map(
    workflow
      .slice(workflow.indexOf("\njobs:\n") + 7)
      .split(/^(?= {2}[\w-]+:$)/m)
      .map((text) => [/^ {2}([\w-]+):/.exec(text)?.[1] ?? "", text]),
  );
  const deploy = jobs.get("deploy") ?? "";

  it("deploys only what has passed every other job", () => {
    const needs = /needs: \[(.*)\]/.exec(deploy)?.[1]?.split(", ") ?? [];
    expect(needs.sort()).toEqual([...jobs.keys()].filter((name) => name !== "deploy").sort());
  });

  it("deploys only main, and only once AWS is set up", () => {
    expect(deploy).toContain(
      "if: github.event_name == 'push' && github.ref == 'refs/heads/main' && vars.AWS_DEPLOY_ROLE != ''",
    );
  });

  it("lets no other job sign in to AWS", () => {
    for (const [name, text] of jobs) {
      expect(text.includes("id-token: write"), name).toBe(name === "deploy");
    }
    expect(workflow.slice(0, workflow.indexOf("\njobs:\n"))).not.toContain("id-token");
  });
});
