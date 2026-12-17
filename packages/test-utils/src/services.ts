// The real services, each as a process of its own, for tests of the whole
// system. Nothing in them is replaced: what is a stand-in is what their
// settings point at.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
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

interface Process {
  ready: Promise<void>;
  log: () => string;
  kill: () => void;
}

function run(name: string, env: Record<string, string>): Process {
  const main = new URL(`../../../services/${name}/src/main.ts`, import.meta.url);
  const child = spawn(process.execPath, ["--conditions=@uplifta/source", fileURLToPath(main)], {
    // Nothing else of our own environment: it may hold sandbox keys.
    env: { PATH: process.env["PATH"], OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  const ready = new Promise<void>((resolve, reject) => {
    const read = (chunk: Buffer) => {
      log += chunk.toString();
      if (log.includes('"url":"http:')) resolve();
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", () => {
      reject(new Error(`${name} stopped early:\n${log}`));
    });
  });
  // A failed start is reported by whoever waits for it.
  ready.catch(() => undefined);
  return { ready, log: () => log, kill: () => child.kill("SIGKILL") };
}

export interface ServiceOptions<Name extends string> {
  pgUrl: string;
  brokers: readonly string[];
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
  stop: () => void;
}

/** Starts services with a database each, and waits until all of them listen. */
export async function startServices<Name extends string>(
  options: ServiceOptions<Name>,
): Promise<Services<Name>> {
  const { pgUrl, brokers, names, all, keys, env } = options;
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
  const running = names.map((name) =>
    run(name, {
      ...addresses,
      PORT: String(ports.get(name)),
      DATABASE_URL: databaseOf(name),
      ...(SEPARATE_OWNER.has(name) ? { DATABASE_OWNER_URL: databaseOf(name, "owner") } : {}),
      KAFKA_BROKERS: brokers.join(","),
      SERVICE_PUBLIC_KEYS: keys.publicKeys,
      [`SERVICE_PRIVATE_KEY_${variable(name)}`]: keys.privateKeyOf(name),
      ...own[name],
    }),
  );
  const stop = () => {
    for (const { kill } of running) kill();
  };
  try {
    await Promise.all(running.map(({ ready }) => ready));
  } catch (error) {
    stop();
    throw error;
  }
  return { urlOf, databaseOf, logs: () => running.map(({ log }) => log()).join("\n"), stop };
}
