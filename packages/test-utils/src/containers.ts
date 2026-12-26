// Real Postgres and Redpanda for integration tests (Testcontainers).
//
// Start them once per test project in a Vitest globalSetup, hand the
// addresses to the tests with `provide`, and give each test file its own
// database with `createTestDatabase`, so files never share state.
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { RedpandaContainer } from "@testcontainers/redpanda";
import pg from "pg";
import { GenericContainer, ImageName, Wait, getContainerRuntimeClient } from "testcontainers";
import {
  MAILPIT_IMAGE,
  POSTGRES_IMAGE,
  RABBITMQ_IMAGE,
  REDIS_IMAGE,
  REDPANDA_IMAGE,
  VAULT_IMAGE,
} from "./images.ts";

export interface Running {
  stop(): Promise<void>;
}

/** Starts Postgres. `url` is a superuser URL to its `postgres` database. */
export async function startPostgres(): Promise<Running & { url: string }> {
  const container = await new PostgreSqlContainer(POSTGRES_IMAGE)
    .withDatabase("postgres")
    // Tests create many short-lived connections; keep the default generous.
    .withCommand(["postgres", "-c", "max_connections=300", "-c", "fsync=off"])
    .start();
  return {
    url: container.getConnectionUri(),
    stop: async () => {
      await container.stop();
    },
  };
}

/** Starts Redis, without a password. */
export async function startRedis(): Promise<Running & { url: string }> {
  const container = await new GenericContainer(REDIS_IMAGE)
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage("Ready to accept connections"))
    .start();
  return {
    url: `redis://${container.getHost()}:${String(container.getMappedPort(6379))}`,
    stop: async () => {
      await container.stop();
    },
  };
}

/**
 * Starts RabbitMQ as the local stack has it.
 * `dropConnections` cuts everybody off, as a broken network would. `down`
 * ends the broker but not its container, so that `up` finds the same port.
 */
export async function startRabbitMq(): Promise<
  Running & {
    /** As the administrator. */
    url: string;
    urlFor(user: string, password: string): string;
    /** `rabbitmqctl`, which makes users, for instance. */
    ctl: (command: string[]) => Promise<string>;
    /** Where Prometheus finds its metrics, from the host: host:port. */
    metrics: string;
    dropConnections(): Promise<void>;
    /** Loses all it holds, users too, as with a new disk. */
    reset(): Promise<void>;
    down(): Promise<void>;
    up(): Promise<void>;
  }
> {
  const container = await new GenericContainer(RABBITMQ_IMAGE)
    .withCopyFilesToContainer([
      {
        source: fileURLToPath(new URL("../../../infra/rabbitmq/rabbitmq.conf", import.meta.url)),
        target: "/etc/rabbitmq/conf.d/20-uplifta.conf",
      },
    ])
    .withExposedPorts(5672, 15692)
    .withWaitStrategy(Wait.forLogMessage("Server startup complete"))
    .withStartupTimeout(150_000)
    .start();
  const ctl = async (command: string[]) => {
    const { exitCode, output, stdout } = await container.exec(["rabbitmqctl", ...command], {
      user: "rabbitmq",
    });
    if (exitCode !== 0) throw new Error(output);
    return stdout;
  };
  const control = (...command: string[]) => ctl(command);
  const at = `${container.getHost()}:${String(container.getMappedPort(5672))}`;
  return {
    url: `amqp://guest:guest@${at}`,
    urlFor: (user, password) => `amqp://${user}:${password}@${at}`,
    ctl,
    metrics: `${container.getHost()}:${String(container.getMappedPort(15692))}`,
    dropConnections: async () => {
      await control("close_all_connections", "test");
    },
    reset: async () => {
      await control("stop_app");
      await control("reset");
      await control("start_app");
      await control("await_startup");
    },
    down: async () => {
      await control("stop_app");
    },
    up: async () => {
      await control("start_app");
      await control("await_startup");
    },
    stop: async () => {
      await container.stop();
    },
  };
}

/**
 * Starts Vault with the local stack's settings: empty and sealed. A restart
 * keeps its data, seals it again and can change `url`.
 */
export async function startVault(): Promise<
  Running & { readonly url: string; restart(): Promise<void> }
> {
  const container = await new GenericContainer(VAULT_IMAGE)
    .withCommand(["server"])
    .withEnvironment({ SKIP_SETCAP: "true" })
    .withCopyFilesToContainer([
      {
        source: fileURLToPath(new URL("../../../infra/vault/server.json", import.meta.url)),
        target: "/vault/config/server.json",
      },
    ])
    .withExposedPorts(8200)
    .withWaitStrategy(Wait.forHttp("/v1/sys/health?sealedcode=200&uninitcode=200", 8200))
    .start();
  return {
    get url() {
      return `http://${container.getHost()}:${String(container.getMappedPort(8200))}`;
    },
    restart: () => container.restart(),
    stop: async () => {
      await container.stop();
    },
  };
}

/** Starts Mailpit, which takes every email and delivers none. `apiUrl` shows what came. */
export async function startMailpit(): Promise<Running & { smtpUrl: string; apiUrl: string }> {
  const container = await new GenericContainer(MAILPIT_IMAGE)
    .withExposedPorts(1025, 8025)
    .withWaitStrategy(Wait.forHttp("/readyz", 8025))
    .start();
  const at = (port: number) => `${container.getHost()}:${String(container.getMappedPort(port))}`;
  return {
    smtpUrl: `smtp://${at(1025)}`,
    apiUrl: `http://${at(8025)}`,
    stop: async () => {
      await container.stop();
    },
  };
}

/**
 * Redpanda reserves 11,000 of the machine's 65,536 slots for asynchronous I/O,
 * so a sixth one would not start, and `npm test` runs one for each project
 * that needs it. With this flag it reserves 2,000, plenty for tests.
 */
class SmallRedpandaContainer extends RedpandaContainer {
  protected override async beforeContainerCreated(): Promise<void> {
    await super.beforeContainerCreated();
    const [flag = "", script = ""] = this.createOpts.Cmd ?? [];
    // Its two files say that nobody has to sign in, whatever `enable_sasl` says.
    // Without those lines it is as the stack's: open until `enable_sasl` is set.
    const asks = script.replace(
      "exec rpk",
      "sed -i '/authentication_method: none/d; /kafka_enable_authorization/d' " +
        "/etc/redpanda/redpanda.yaml /etc/redpanda/.bootstrap.yaml; exec rpk",
    );
    if (asks === script) throw new Error("Testcontainers starts Redpanda in another way now");
    this.withCommand([flag, `${asks} --max-networking-io-control-blocks=1000`]);
  }
}

/**
 * Starts a single-node Redpanda (Kafka API). `pause` freezes it: connections
 * stay, and nobody answers on them.
 */
export async function startRedpanda(): Promise<
  Running & {
    brokers: string[];
    /** Where Prometheus finds its metrics, from the host: host:port. */
    metrics: string;
    /** `rpk` in the container, which makes users and rules, for instance. */
    rpk: (args: string[]) => Promise<string>;
    /** All that `rpk` says in that many seconds, for what does not end by itself. */
    rpkFor: (seconds: number, args: string[]) => Promise<string>;
    pause(): Promise<void>;
    unpause(): Promise<void>;
  }
> {
  const container = await new SmallRedpandaContainer(REDPANDA_IMAGE).start();
  const docker = (await getContainerRuntimeClient()).container.getById(container.getId());
  return {
    brokers: [container.getBootstrapServers()],
    metrics: `${container.getHost()}:${String(container.getMappedPort(9644))}`,
    rpk: async (args) => {
      const { exitCode, output, stdout } = await container.exec(["rpk", ...args]);
      if (exitCode !== 0) throw new Error(output);
      return stdout;
    },
    rpkFor: async (seconds, args) => {
      const { output } = await container.exec(["timeout", String(seconds), "rpk", ...args]);
      return output;
    },
    pause: async () => {
      await docker.pause();
    },
    unpause: async () => {
      await docker.unpause();
    },
    stop: async () => {
      await container.stop();
    },
  };
}

async function asAdmin(url: string, fn: (client: pg.Client) => Promise<unknown>): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await fn(client);
  } finally {
    await client.end();
  }
}

/** Creates an empty database and returns its URL. `prefix` makes logs readable. */
export async function createTestDatabase(adminUrl: string, prefix = "test"): Promise<string> {
  const name = `${prefix.replace(/[^a-z0-9_]/gi, "_").toLowerCase()}_${randomBytes(4).toString("hex")}`;
  await asAdmin(adminUrl, (admin) => admin.query(`CREATE DATABASE ${name}`));
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

/**
 * Creates an empty database owned by `<role>_owner`, with `role` limited as
 * infra/postgres/init limits it, so tests run with the privileges the service
 * really has. Migrate with `ownerUrl`; connect the service with `url`.
 */
export async function createOwnedTestDatabase(
  adminUrl: string,
  role: string,
): Promise<{ url: string; ownerUrl: string }> {
  if (!/^[a-z][a-z0-9_]*$/.test(role)) throw new Error(`Not a role name: ${role}`);
  const owner = `${role}_owner`;
  // Roles belong to the whole server, so test files running together share
  // them. Advisory locks belong to one database: take it in the shared one.
  await asAdmin(adminUrl, async (admin) => {
    await admin.query("SELECT pg_advisory_lock(hashtext('test-utils.roles'))");
    for (const login of [role, owner]) {
      const { rowCount } = await admin.query("SELECT FROM pg_roles WHERE rolname = $1", [login]);
      if (rowCount === 0) await admin.query(`CREATE ROLE ${login} LOGIN PASSWORD 'test'`);
    }
  });
  const databaseUrl = await createTestDatabase(adminUrl, role);
  const name = new URL(databaseUrl).pathname.slice(1);
  await asAdmin(databaseUrl, (admin) =>
    admin.query(`
      ALTER DATABASE ${name} OWNER TO ${owner};
      REVOKE ALL ON DATABASE ${name} FROM PUBLIC;
      GRANT CONNECT ON DATABASE ${name} TO ${role};
      ALTER SCHEMA public OWNER TO ${owner};
      REVOKE ALL ON SCHEMA public FROM PUBLIC;
      GRANT USAGE ON SCHEMA public TO ${role};`),
  );
  const urlFor = (login: string) => {
    const url = new URL(databaseUrl);
    url.username = login;
    url.password = "test";
    return url.toString();
  };
  return { url: urlFor(role), ownerUrl: urlFor(owner) };
}

/** A unique topic name, so test files never read each other's messages. */
export function uniqueTopic(prefix = "test"): string {
  return `${prefix}.${randomBytes(4).toString("hex")}`;
}

/**
 * Creates topics (idempotent: existing ones are left alone). Suites that start
 * at once may create the same topic between our listing and our asking: the
 * broker then refuses ours, which is fine once every topic is there.
 */
export async function createTopics(
  brokers: string[],
  topics: string[],
  partitions = 3,
): Promise<void> {
  const { Admin } = await import("@platformatic/kafka");
  const admin = new Admin({ clientId: "test-utils", bootstrapBrokers: brokers });
  const missing = async () => {
    const existing = new Set(await admin.listTopics());
    return topics.filter((t) => !existing.has(t));
  };
  try {
    const wanted = await missing();
    if (wanted.length === 0) return;
    try {
      await admin.createTopics({ topics: wanted, partitions, replicas: 1 });
    } catch (error) {
      if ((await missing()).length > 0) throw error;
    }
  } finally {
    await admin.close();
  }
}

export interface ReadMessage {
  key: string;
  value: string;
  headers: Record<string, string>;
  partition: number;
  offset: bigint;
}

/**
 * Reads a topic from the start until `expected` matching messages have
 * arrived, then keeps reading for `settleMs` more to catch any extra
 * (duplicate) ones. Returns the matching messages. Fails if `expected` are
 * not there within `timeoutMs`. `match` lets tests that share a topic count
 * only their own messages.
 */
export async function readTopic(
  brokers: string[],
  topic: string,
  options: {
    expected: number;
    match?: (m: ReadMessage) => boolean;
    timeoutMs?: number;
    settleMs?: number;
  },
): Promise<ReadMessage[]> {
  const { Consumer, stringDeserializers } = await import("@platformatic/kafka");
  const consumer = new Consumer({
    clientId: "test-utils-reader",
    groupId: `reader-${randomBytes(4).toString("hex")}`,
    bootstrapBrokers: brokers,
    deserializers: stringDeserializers,
  });
  const messages: ReadMessage[] = [];
  try {
    const stream = await consumer.consume({
      topics: [topic],
      mode: "earliest",
      autocommit: false,
      maxWaitTime: 200,
    });
    const deadline = Date.now() + (options.timeoutMs ?? 30_000);
    let settleUntil: number | undefined;
    await new Promise<void>((resolve, reject) => {
      const timer = setInterval(() => {
        const now = Date.now();
        if (settleUntil !== undefined && now >= settleUntil) finish();
        else if (settleUntil === undefined && now >= deadline) {
          finish(
            new Error(
              `readTopic(${topic}): got ${String(messages.length)} of ${String(options.expected)}`,
            ),
          );
        }
      }, 50);
      const finish = (error?: Error) => {
        clearInterval(timer);
        stream.removeAllListeners("data");
        if (error) reject(error);
        else resolve();
      };
      stream.on("data", (m) => {
        const message: ReadMessage = {
          key: m.key,
          value: m.value,
          headers: Object.fromEntries(m.headers),
          partition: m.partition,
          offset: m.offset,
        };
        if (options.match && !options.match(message)) return;
        messages.push(message);
        if (settleUntil === undefined && messages.length >= options.expected) {
          settleUntil = Date.now() + (options.settleMs ?? 1500);
        }
      });
      stream.on("error", (e: Error) => {
        finish(e);
      });
    });
    await stream.close();
  } finally {
    await consumer.close(true);
  }
  return messages;
}

/**
 * Runs a tool from an image once, with `folder` at /work, and gives back its
 * exit code and everything it wrote, also when it fails: for promtool and amtool.
 */
export async function runTool(
  image: string,
  entrypoint: string,
  args: string[],
  folder: string,
): Promise<{ code: number; output: string }> {
  const client = await getContainerRuntimeClient();
  await client.image.pull(ImageName.fromString(image));
  const container = await client.container.dockerode.createContainer({
    Image: image,
    Entrypoint: [entrypoint],
    Cmd: args,
    WorkingDir: "/work",
    // One stream, as written: no headers to take apart.
    Tty: true,
    HostConfig: { Binds: [`${folder}:/work:ro`] },
  });
  try {
    await container.start();
    const { StatusCode } = (await container.wait()) as { StatusCode: number };
    const output = await container.logs({ stdout: true, stderr: true, follow: false });
    return { code: StatusCode, output: output.toString("utf8") };
  } finally {
    await container.remove({ force: true });
  }
}
