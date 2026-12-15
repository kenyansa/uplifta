import { createLogger, type Logger } from "@uplifta/logger";
import type { App } from "./app.ts";

export interface StartContext {
  logger: Logger;
  /**
   * Registers something to close on shutdown: a pool, the outbox relay, a
   * consumer. Closed one at a time, last registered first, after the HTTP
   * server has finished its requests. Register each as soon as it is open.
   */
  onShutdown: (resource: string, close: () => unknown) => void;
}

export interface RunOptions {
  service: string;
  host: string;
  port: number;
  /** From startServiceTelemetry, started before this module was loaded. */
  telemetry: { shutdown(): Promise<void> };
  /** Opens the service's resources and builds its app. */
  start(context: StartContext): Promise<App>;
  /** Exit 1 if shutdown takes longer. Default 25 s: under the usual 30 s before SIGKILL. */
  shutdownTimeoutMs?: number;
}

/**
 * Runs a service until SIGTERM or SIGINT, then drains it: stop accepting,
 * finish requests in hand, close resources in reverse order, flush telemetry,
 * exit 0. A failed start or an uncaught error takes the same path, exit 1.
 */
export async function runService(options: RunOptions): Promise<void> {
  const logger = createLogger({ service: options.service });
  const resources: { name: string; close: () => unknown }[] = [];
  let stopping = false;
  let waitingFor = "";

  async function stop(code: number): Promise<void> {
    if (stopping) return;
    stopping = true;
    let exitCode = code;
    setTimeout(() => {
      logger.fatal({ waiting_for: waitingFor }, "shutdown timed out");
      process.exit(1);
    }, options.shutdownTimeoutMs ?? 25_000).unref();

    for (const resource of resources.reverse()) {
      waitingFor = resource.name;
      try {
        await resource.close();
        logger.info({ resource: resource.name }, "closed");
      } catch (error) {
        exitCode = 1;
        logger.error({ err: error, resource: resource.name }, "could not close");
      }
    }
    logger.info({ code: exitCode }, "service stopped");
    waitingFor = "telemetry";
    await options.telemetry.shutdown().catch(() => undefined);
    process.exit(exitCode);
  }

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      logger.info({ signal }, "shutting down");
      void stop(0);
    });
  }
  // After an uncaught error the process state is unknown: never carry on.
  process.on("uncaughtException", (error) => {
    logger.fatal({ err: error }, "uncaught error");
    void stop(1);
  });
  process.on("unhandledRejection", (reason) => {
    logger.fatal({ err: reason }, "unhandled rejection");
    void stop(1);
  });

  try {
    const app = await options.start({
      logger,
      onShutdown: (name, close) => resources.push({ name, close }),
    });
    resources.push({ name: "http", close: () => app.close() });
    const url = await app.listen({
      host: options.host,
      port: options.port,
      listenTextResolver: () => "",
    });
    logger.info({ url }, "service started");
  } catch (error) {
    logger.fatal({ err: error }, "service failed to start");
    await stop(1);
  }
}
