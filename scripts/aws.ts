// The AWS demo (PLAN 5.2, infra/aws/demo/README.md). After `terraform apply`:
//
//   npm run aws:secrets   copy the sandbox keys from .env to AWS, encrypted
//   npm run aws:deploy    build this commit, and upload images and web apps
//   npm run aws:update    if the instance runs, give it that release; else do nothing
//   npm run aws:up        start the instance, wait until all is ready, wake the apps
//   npm run aws:down      stop the instance; the apps say that the demo is asleep
//   npm run aws:status    is it running, and until when
//
// Uses your own AWS credentials, from the environment or ~/.aws.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  DescribeInstancesCommand,
  EC2Client,
  StartInstancesCommand,
  StopInstancesCommand,
} from "@aws-sdk/client-ec2";
import {
  DescribeImagesCommand,
  ECRClient,
  GetAuthorizationTokenCommand,
} from "@aws-sdk/client-ecr";
import { CopyObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  DescribeInstanceInformationCommand,
  GetCommandInvocationCommand,
  GetParametersByPathCommand,
  PutParameterCommand,
  SendCommandCommand,
  SSMClient,
} from "@aws-sdk/client-ssm";
import {
  APPS,
  AWAKE,
  NEEDED_SECRETS,
  PARAMETERS,
  SHARED_SECRETS,
  nameOf,
  upload,
} from "./lib/aws-demo.ts";
import { buildImage, scanImage } from "./lib/image.ts";
import { parseEnv } from "./lib/local-env.ts";

const root = join(import.meta.dirname, "..");
const stack = join(root, "infra", "aws", "demo", "stack");
const givenRegion = process.env["AWS_REGION"]?.trim() ?? "";
const region = givenRegion === "" ? "eu-west-1" : givenRegion;
const [ec2, ecr, s3, ssm] = [
  new EC2Client({ region }),
  new ECRClient({ region }),
  new S3Client({ region }),
  new SSMClient({ region }),
];

const print = (line: string) => process.stdout.write(`${line}\n`);

function run(command: string, args: string[], options: { env?: object; input?: string } = {}) {
  const { status } = spawnSync(command, args, {
    cwd: root,
    env: { ...process.env, ...options.env },
    stdio: [options.input === undefined ? "ignore" : "pipe", "inherit", "inherit"],
    ...(options.input === undefined ? {} : { input: options.input }),
  });
  if (status !== 0) throw new Error(`${command} ${args.slice(0, 3).join(" ")} failed`);
}

function git(...args: string[]): string {
  const { status, stdout } = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (status !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return stdout.trim();
}

async function readConfig(): Promise<(name: string) => string> {
  const found = new Map<string, string>();
  let NextToken: string | undefined;
  do {
    const page = await ssm.send(
      new GetParametersByPathCommand({
        Path: `${PARAMETERS}/config`,
        ...(NextToken === undefined ? {} : { NextToken }),
      }),
    );
    for (const { Name = "", Value = "" } of page.Parameters ?? []) found.set(nameOf(Name), Value);
    NextToken = page.NextToken;
  } while (NextToken !== undefined);
  return (name) => {
    const value = found.get(name);
    if (value === undefined) {
      throw new Error(
        name === "release"
          ? "Nothing is deployed yet: npm run aws:deploy"
          : `No ${name} in ${region}: has terraform apply run there?`,
      );
    }
    return value;
  };
}

/** Asks until the answer is not undefined. */
async function until<T>(
  what: string,
  minutes: number,
  ask: () => Promise<T | undefined>,
): Promise<T> {
  const end = Date.now() + minutes * 60_000;
  for (;;) {
    const answer = await ask();
    if (answer !== undefined) return answer;
    if (Date.now() > end) throw new Error(`Waited ${String(minutes)} minutes for ${what}`);
    await sleep(5000);
  }
}

async function instance(id: string) {
  const { Reservations } = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [id] }));
  const found = Reservations?.[0]?.Instances?.[0];
  if (found === undefined) throw new Error(`There is no instance ${id}`);
  return { state: found.State?.Name ?? "unknown", started: found.LaunchTime };
}

const reach = (id: string, state: string) =>
  until(`the instance to be ${state}`, 10, async () =>
    (await instance(id)).state === state ? true : undefined,
  );

async function secrets(): Promise<void> {
  const config = await readConfig();
  const env = parseEnv(readFileSync(join(root, ".env"), "utf8"));
  const missing = NEEDED_SECRETS.filter((name) => (env.get(name) ?? "") === "");
  if (missing.length > 0) throw new Error(`Empty in .env: ${missing.join(", ")}`);
  const given = SHARED_SECRETS.filter((name) => (env.get(name) ?? "") !== "");
  // One at a time: AWS slows down who writes many at once.
  for (const name of given) {
    await ssm.send(
      new PutParameterCommand({
        Name: `${PARAMETERS}/secret/${name}`,
        Value: env.get(name) ?? "",
        Type: "SecureString",
        KeyId: config("kms-key"),
        Overwrite: true,
      }),
    );
  }
  print(`Stored ${String(given.length)} secrets. The instance takes them at its next aws:up.`);
}

async function images(repository: string, release: string): Promise<void> {
  const tag = `app-${release}`;
  // A tag never changes, so what is there already is the same.
  const exists = await ecr
    .send(
      new DescribeImagesCommand({
        repositoryName: repository.slice(repository.indexOf("/") + 1),
        imageIds: [{ imageTag: tag }],
      }),
    )
    .then(() => true)
    .catch((error: unknown) => {
      if ((error as Error).name === "ImageNotFoundException") return false;
      throw error;
    });
  if (exists) return;
  print(`Building, scanning and pushing ${tag}`);
  buildImage(`${repository}:${tag}`);
  scanImage(`${repository}:${tag}`);
  const { authorizationData } = await ecr.send(new GetAuthorizationTokenCommand({}));
  const token = Buffer.from(authorizationData?.[0]?.authorizationToken ?? "", "base64").toString();
  run(
    "docker",
    ["login", "--username", "AWS", "--password-stdin", repository.split("/")[0] ?? ""],
    {
      input: token.slice(token.indexOf(":") + 1),
    },
  );
  run("docker", ["push", `${repository}:${tag}`]);
}

async function sites(config: (name: string) => string): Promise<void> {
  const env = { AUTH_ISSUER: `${config("auth-url")}/realms/uplifta` };
  run("npx", ["turbo", "run", "build", "--filter=./packages/*"]);
  for (const app of APPS) {
    const folder = app === "field" ? "field-app" : `${app}-web`;
    run("npm", ["run", "build", "-w", `apps/${folder}`], { env });
    const dist = join(root, "apps", folder, "dist");
    const files = readdirSync(dist, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(dist.length + 1))
      // The page is last: it names the others.
      .sort((a, b) => Number(a.endsWith(".html")) - Number(b.endsWith(".html")));
    for (const file of files) {
      const { key, type, cache } = upload(file);
      await s3.send(
        new PutObjectCommand({
          Bucket: config(`${app}-bucket`),
          Key: key,
          Body: readFileSync(join(dist, file)),
          ContentType: type,
          CacheControl: cache,
        }),
      );
    }
    print(`Uploaded ${app}: ${String(files.length)} files`);
  }
}

async function deploy(): Promise<void> {
  if (git("status", "--porcelain") !== "") {
    throw new Error("There are uncommitted changes. A release is a commit: commit them first.");
  }
  const config = await readConfig();
  const release = git("rev-parse", "--short=12", "HEAD");
  await images(config("images"), release);
  await sites(config);
  await ssm.send(
    new PutParameterCommand({
      Name: `${PARAMETERS}/config/release`,
      Value: release,
      Type: "String",
      Overwrite: true,
    }),
  );
  print(`Deployed ${release}. npm run aws:up starts it.`);
}

/** Runs start.sh on the instance, through Session Manager's agent. */
async function startStack(id: string, release: string): Promise<void> {
  await until("the instance to answer", 10, async () => {
    const { InstanceInformationList } = await ssm.send(
      new DescribeInstanceInformationCommand({ Filters: [{ Key: "InstanceIds", Values: [id] }] }),
    );
    return InstanceInformationList?.[0]?.PingStatus === "Online" ? true : undefined;
  });
  const script = readFileSync(join(stack, "start.sh"), "utf8");
  const { Command } = await ssm.send(
    new SendCommandCommand({
      InstanceIds: [id],
      DocumentName: "AWS-RunShellScript",
      Parameters: {
        // The document runs what it is given with sh.
        commands: [
          `export HOME=/root REGION=${region} RELEASE=${release}`,
          "bash -s <<'UPLIFTA_START'",
          ...script.split("\n"),
          "UPLIFTA_START",
        ],
        executionTimeout: ["2400"],
      },
    }),
  );
  const CommandId = Command?.CommandId ?? "";
  print("Starting the stack. The first time takes about 15 minutes, later about 5.");
  await sleep(5000);
  const { Status, StandardOutputContent, StandardErrorContent } = await until(
    "the stack to start",
    41,
    async () => {
      const result = await ssm.send(new GetCommandInvocationCommand({ CommandId, InstanceId: id }));
      return ["Pending", "InProgress", "Delayed"].includes(result.Status ?? "")
        ? undefined
        : result;
    },
  );
  if (Status !== "Success") {
    throw new Error(
      `The stack did not start (${String(Status)}):\n${StandardOutputContent ?? ""}${StandardErrorContent ?? ""}\n` +
        "The instance still runs, so that you can look: npm run aws:down stops it.",
    );
  }
}

/** From here, the way a visitor comes. */
async function checkFromOutside(config: (name: string) => string): Promise<void> {
  const issuer = `${config("auth-url")}/realms/uplifta`;
  const checks: [string, string, (body: string) => boolean][] = [
    ["the API", `${config("connect-url")}/api/insights/impact`, () => true],
    [
      "sign-in",
      `${issuer}/.well-known/openid-configuration`,
      (body) => (JSON.parse(body) as { issuer?: string }).issuer === issuer,
    ],
  ];
  for (const [what, url, isRight] of checks) {
    await until(`${what} at ${url}`, 3, async () => {
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000) }).catch(
        () => undefined,
      );
      if (response?.ok !== true) return undefined;
      return isRight(await response.text()) ? true : undefined;
    });
  }
}

async function wake(config: (name: string) => string): Promise<void> {
  for (const app of APPS) {
    const Bucket = config(`${app}-bucket`);
    for (const { page, keptAs } of AWAKE) {
      if (page === "sw.js" && app !== "field") continue;
      await s3.send(
        new CopyObjectCommand({ Bucket, Key: page, CopySource: `${Bucket}/${keptAs}` }),
      );
    }
  }
}

async function up(): Promise<void> {
  const config = await readConfig();
  const [id, release] = [config("instance-id"), config("release")];
  const { state } = await instance(id);
  if (state === "stopping") await reach(id, "stopped");
  if (state !== "running" && state !== "pending") {
    await ec2.send(new StartInstancesCommand({ InstanceIds: [id] }));
    print("Started the instance. It costs money from now until it stops.");
  }
  await reach(id, "running");
  await startStack(id, release);
  await checkFromOutside(config);
  await wake(config);
  print("The demo is awake:");
  for (const app of APPS) print(`  ${app.padEnd(8)}${config(`${app}-url`)}`);
  print("It stops by itself 4 hours after its start. Sooner: npm run aws:down");
}

/** For the pipeline: it never starts the instance, which would cost money at every merge. */
async function update(): Promise<void> {
  const config = await readConfig();
  const [id, release] = [config("instance-id"), config("release")];
  const { state } = await instance(id);
  if (state !== "running") {
    print(`The instance is ${state}. It takes ${release} at its next aws:up.`);
    return;
  }
  await startStack(id, release);
  await checkFromOutside(config);
  await wake(config);
  print(`The demo runs ${release}.`);
}

async function down(): Promise<void> {
  const id = (await readConfig())("instance-id");
  await ec2.send(new StopInstancesCommand({ InstanceIds: [id] }));
  await reach(id, "stopped");
  print("The instance is stopped, and the apps say that the demo is asleep.");
}

async function status(): Promise<void> {
  const { state, started } = await instance((await readConfig())("instance-id"));
  const since = state === "running" && started ? `, since ${started.toISOString()}` : "";
  print(`The instance is ${state}${since}.`);
}

const commands: Record<string, () => Promise<void>> = {
  secrets,
  deploy,
  update,
  up,
  down,
  status,
};
const command = commands[process.argv[2] ?? ""];
if (command === undefined) throw new Error(`Usage: aws.ts ${Object.keys(commands).join("|")}`);
if (!existsSync(join(root, ".env")) && command === secrets) throw new Error("There is no .env");
try {
  await command();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
