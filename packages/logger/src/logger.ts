// Structured JSON logs (CLAUDE.md §5.6): one object per line with `service`,
// `trace_id`, `span_id` and, via child loggers, `principal_id`. Everything
// passes through the redaction layer before it is written. Once telemetry is
// started, each written line is also shipped to Loki (./otel-logs.ts).
import {
  pino,
  stdTimeFunctions,
  type Bindings,
  type ChildLoggerOptions,
  type DestinationStream,
  type LogFn,
  type Logger,
} from "pino";
import { withOtelLogs } from "./otel-logs.ts";
import { currentSpanId, currentTraceId } from "./propagation.ts";
import { redact, scrubText } from "./redact.ts";

export type { Logger } from "pino";

export interface LoggerOptions {
  /** The service name, e.g. `ledger-svc`. Added to every line. */
  service: string;
  /** Defaults to LOG_LEVEL, then `info`. */
  level?: string;
  /** Defaults to stdout. Tests pass their own. */
  destination?: DestinationStream;
}

function scrubArg(arg: unknown): unknown {
  return typeof arg === "string" ? scrubText(arg) : redact(arg);
}

/** Redacts every argument of a log call: the merge object, the message and printf args. */
function redactArgs(args: unknown[]): unknown[] {
  const [first, ...rest] = args;
  if (first instanceof Error) {
    // pino's convention: log the error under `err`, with its message as msg.
    const message = rest.length > 0 ? rest.map(scrubArg) : [scrubText(first.message)];
    return [{ err: redact(first) }, ...message];
  }
  return args.map(scrubArg);
}

/**
 * pino's `formatters.bindings` only sees the base bindings, so child bindings
 * (`logger.child({ ... })`) are redacted here. pino creates each child with
 * Object.create(parent), so patching the root once covers every descendant;
 * the patch uses `this`, so a grandchild keeps its parent's bindings.
 */
function redactChildBindings(logger: Logger): Logger {
  // Typed loosely: pino's generic Logger<Levels> types do not survive `this`.
  type ChildFn = (this: unknown, bindings: Bindings, options?: ChildLoggerOptions) => Logger;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called below with .call(this)
  const pinoChild = logger.child as unknown as ChildFn;
  function child(this: unknown, bindings: Bindings, childOptions?: ChildLoggerOptions): Logger {
    return pinoChild.call(this, redact(bindings) as Bindings, childOptions);
  }
  logger.child = child as unknown as Logger["child"];
  return logger;
}

export function createLogger(options: LoggerOptions): Logger {
  const level = options.level ?? process.env["LOG_LEVEL"] ?? "info";
  const logger = pino(
    {
      level,
      base: { service: options.service },
      messageKey: "msg",
      timestamp: stdTimeFunctions.isoTime,
      formatters: {
        level: (label) => ({ level: label }),
        bindings: (bindings) => redact(bindings) as Record<string, unknown>,
      },
      // Errors are serialised (and scrubbed) by redactArgs, not by pino.
      serializers: { err: (err: unknown) => err },
      mixin: () => {
        const traceId = currentTraceId();
        return traceId === undefined ? {} : { trace_id: traceId, span_id: currentSpanId() };
      },
      hooks: {
        logMethod(args, method) {
          method.apply(this, redactArgs(args) as Parameters<LogFn>);
        },
      },
    },
    withOtelLogs(options.destination ?? pino.destination({ sync: false })),
  );
  return redactChildBindings(logger);
}
