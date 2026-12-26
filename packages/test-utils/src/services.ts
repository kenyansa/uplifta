// The real services, each as a process of its own, for tests of the whole
// system. Nothing in them is replaced: what is a stand-in is what their
// settings point at.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createOwnedTestDatabase, createTestDatabase } from "./containers.ts";

export async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

/** These connect with fewer rights than the owner of their tables has. */
const SEPARATE_OWNER = new Set(["ledger-svc", "audit-svc"]);

const variable = (name: string) => name.replaceAll("-", "_").toUpperCase();

/**
 * Ends services when this process is gone, however it went: a signal, SIGKILL
 * included, gives us no chance to do it ourselves. It notices because the pipe
 * to it closes, and it has a process group of its own, so that what ends us
 * with Ctrl-C does not end it.
 */
const WATCH = `
  const pids = new Set();
  require("node:readline").createInterface({ input: process.stdin })
    .on("line", (line) => {
      const pid = Number(line.slice(1));
      if (line[0] === "+") pids.add(pid); else pids.delete(pid);
    })
    .on("close", () => {
      for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch {}
    });`;

export interface Watch {
  started(pid: number): void;
  ended(pid: number): void;
  close(): void;
}

export function startWatch(): Watch {
  const watcher = spawn(process.execPath, ["-e", WATCH], {
    env: {},
    stdio: ["pipe", "ignore", "ignore"],
    detached: true,
  });
  const { stdin } = watcher;
  // Nothing to be done if it is gone, and no reason to fail a test.
  stdin.on("error", () => undefined);
  watcher.on("error", () => undefined);
  watcher.unref();
  // Nor may it keep us running.
  if (stdin instanceof Socket) stdin.unref();
  return {
    started: (pid) => stdin.write(`+${String(pid)}\n`),
    ended: (pid) => stdin.write(`-${String(pid)}\n`),
    close: () => stdin.end(),
  };
}

/** How much of a log an error shows. */
const TAIL = 5000;
const LISTENING = '"url":"http:';

/** One service: the same port, database and log, however often it is started. */
function service(name: string, env: Record<string, string>, logFile: string, watch: Watch) {
  const main = new URL(`../../../services/${name}/src/main.ts`, import.meta.url);
  let running: { exited: Promise<unknown>; kill: () => void } | undefined;
  const exits: string[] = [];

  async function start(): Promise<void> {
    if (running !== undefined) throw new Error(`${name} is running already`);
    // Straight into a file: a long run writes more than we could hold.
    const out = openSync(logFile, "a");
    const from = statSync(logFile).size;
    const child = spawn(process.execPath, ["--conditions=@uplifta/source", fileURLToPath(main)], {
      // Nothing else of our own environment: it may hold sandbox keys.
      env: { PATH: process.env["PATH"], OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1", ...env },
      stdio: ["ignore", out, out],
    });
    closeSync(out);
    const { pid } = child;
    if (pid !== undefined) watch.started(pid);
    let expected = false;
    const exited = once(child, "exit").then(([code, signal]) => {
      running = undefined;
      if (pid !== undefined) watch.ended(pid);
      if (!expected) exits.push(`${name} stopped by itself (${String(code ?? signal)})`);
    });
    running = {
      exited,
      kill: () => {
        expected = true;
        child.kill("SIGKILL");
      },
    };
    const log = await open(logFile);
    try {
      const chunk = Buffer.alloc(1 << 20);
      let text = "";
      for (let at = from; !text.includes(LISTENING);) {
        const { bytesRead } = await log.read(chunk, 0, chunk.length, at);
        at += bytesRead;
        text += chunk.toString("utf8", 0, bytesRead);
        if (bytesRead > 0) continue;
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`${name} stopped early:\n${text.slice(-TAIL)}`);
        }
        await sleep(50);
      }
    } finally {
      await log.close();
    }
  }

  /** At once, whatever it is doing, as a crash or a lost machine would. */
  async function kill(): Promise<void> {
    const was = running;
    was?.kill();
    await was?.exited;
  }
  return { start, kill, exits };
}

export interface ServiceOptions<Name extends string> {
  pgUrl: string;
  brokers: readonly string[];
  /** Undefined: the broker asks nobody to sign in. */
  kafkaPasswordOf?: (name: Name) => string;
  /** Which to start. */
  names: readonly Name[];
  /** All there are: those not started get an address where nobody answers. */
  all: readonly Name[];
  /** Of `createTestAuth`. */
  keys: { publicKeys: string; privateKeyOf: (name: Name) => string };
  /** What each needs besides. `urlOf` is known before they run. */
  env: (urlOf: (name: Name) => string) => Partial<Record<Name, Record<string, string>>>;
}

export interface Services<Name extends string> {
  urlOf: (name: Name) => string;
  /** To a service's database. `owner` may do what the service itself may not. */
  databaseOf: (name: Name, as?: "owner") => string;
  logs: () => string;
  /** One for each service. */
  logFiles: readonly string[];
  /** Ends a service at once, whatever it is doing. `start` brings it back as it was. */
  kill: (name: Name) => Promise<void>;
  start: (name: Name) => Promise<void>;
  /** The services that ended though nobody told them to. */
  exits: () => string[];
  stop: () => void;
}

/** Starts services with a database each, and waits until all of them listen. */
export async function startServices<Name extends string>(
  options: ServiceOptions<Name>,
): Promise<Services<Name>> {
  const { pgUrl, brokers, names, all, keys, env, kafkaPasswordOf } = options;
  const ports = new Map<Name, number>();
  const databases = new Map<Name, { url: string; ownerUrl: string }>();
  for (const name of names) {
    ports.set(name, await freePort());
    if (SEPARATE_OWNER.has(name)) {
      databases.set(name, await createOwnedTestDatabase(pgUrl, name.replaceAll("-", "_")));
    } else {
      const url = await createTestDatabase(pgUrl, name);
      databases.set(name, { url, ownerUrl: url });
    }
  }
  const urlOf = (name: Name) => `http://127.0.0.1:${String(ports.get(name) ?? 1)}`;
  const databaseOf = (name: Name, as?: "owner") => {
    const found = databases.get(name);
    if (found === undefined) throw new Error(`${name} was not started`);
    return as === "owner" ? found.ownerUrl : found.url;
  };
  const addresses = Object.fromEntries(all.map((name) => [`${variable(name)}_URL`, urlOf(name)]));
  const own = env(urlOf);
  const folder = mkdtempSync(join(tmpdir(), "uplifta-services-"));
  const watch = startWatch();
  const started = new Map(
    names.map((name) => [
      name,
      service(
        name,
        {
          ...addresses,
          PORT: String(ports.get(name)),
          DATABASE_URL: databaseOf(name),
          ...(SEPARATE_OWNER.has(name) ? { DATABASE_OWNER_URL: databaseOf(name, "owner") } : {}),
          KAFKA_BROKERS: brokers.join(","),
          ...(kafkaPasswordOf === undefined
            ? {}
            : { [`KAFKA_PASSWORD_${variable(name)}`]: kafkaPasswordOf(name) }),
          SERVICE_PUBLIC_KEYS: keys.publicKeys,
          [`SERVICE_PRIVATE_KEY_${variable(name)}`]: keys.privateKeyOf(name),
          ...own[name],
        },
        join(folder, `${name}.log`),
        watch,
      ),
    ]),
  );
  const found = (name: Name) => {
    const it = started.get(name);
    if (it === undefined) throw new Error(`${name} was not started`);
    return it;
  };
  const stop = () => {
    process.off("exit", stop);
    for (const { kill } of started.values()) void kill();
    watch.close();
    rmSync(folder, { recursive: true, force: true });
  };
  // A test run that is cut off leaves nobody behind.
  process.once("exit", stop);
  try {
    await Promise.all([...started.values()].map(({ start }) => start()));
  } catch (error) {
    stop();
    throw error;
  }
  const logFiles = names.map((name) => join(folder, `${name}.log`));
  return {
    urlOf,
    databaseOf,
    logFiles,
    logs: () => logFiles.map((file) => readFileSync(file, "utf8")).join("\n"),
    kill: (name) => found(name).kill(),
    start: (name) => found(name).start(),
    exits: () => [...started.values()].flatMap(({ exits }) => exits),
    stop,
  };
}
