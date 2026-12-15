// Errors as problem+json (RFC 9457, which replaced RFC 7807 and kept its
// format). Callers get a stable `code` and the trace id to quote to support;
// they never get the text of an unexpected error.
import { STATUS_CODES } from "node:http";
import { currentTraceId, scrubText } from "@uplifta/logger";
import type { FastifyReply, FastifyRequest } from "fastify";
import { RequestValidationError, type FieldError } from "./zod.ts";

const CODE = /^[a-z][a-z0-9_]*$/;

/** Throw this for an error the caller should see. `detail` is sent to them: no PII. */
export class HttpProblem extends Error {
  readonly status: number;
  /** Stable and machine-readable, e.g. `idempotency_key_reused`. */
  readonly code: string;
  readonly detail: string | undefined;

  constructor(status: number, code: string, detail?: string) {
    if (!CODE.test(code)) throw new TypeError(`Problem code must be snake_case: ${code}`);
    if (STATUS_CODES[status] === undefined || status < 400) {
      throw new TypeError(`Not an HTTP error status: ${String(status)}`);
    }
    super(detail ?? code);
    this.name = "HttpProblem";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

interface ProblemBody {
  type: string;
  title: string;
  status: number;
  code: string;
  detail?: string;
  instance: string;
  trace_id?: string;
  errors?: readonly FieldError[];
}

/** The route pattern, or "unmatched": raw URLs can hold PII and have no bound. */
export function routeOf(request: FastifyRequest): string {
  return request.is404 ? "unmatched" : (request.routeOptions.url ?? "unmatched");
}

export function sendProblem(
  request: FastifyRequest,
  reply: FastifyReply,
  problem: {
    status: number;
    code: string;
    detail?: string | undefined;
    errors?: readonly FieldError[];
  },
): FastifyReply {
  const traceId = currentTraceId();
  const body: ProblemBody = {
    type: `urn:uplifta:problem:${problem.code}`,
    title: STATUS_CODES[problem.status] ?? "Error",
    status: problem.status,
    code: problem.code,
    ...(problem.detail === undefined ? {} : { detail: problem.detail }),
    // Without the query string, which can hold anything.
    instance: request.url.replace(/\?.*$/s, ""),
    ...(traceId === undefined ? {} : { trace_id: traceId }),
    ...(problem.errors === undefined ? {} : { errors: problem.errors }),
  };
  return reply
    .code(problem.status)
    .type("application/problem+json")
    .serializer((value: unknown) => JSON.stringify(value))
    .send(body);
}

function snakeCase(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "_");
}

export function handleError(
  error: unknown,
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply {
  if (error instanceof RequestValidationError) {
    const part = error.validationContext ?? "request";
    return sendProblem(request, reply, {
      status: 400,
      code: "validation_failed",
      errors: error.fields.map(({ path, message }) => ({
        path: path === "" ? part : `${part}.${path}`,
        message: scrubText(message),
      })),
    });
  }
  if (error instanceof HttpProblem) {
    if (error.status >= 500)
      request.log.error({ err: error, route: routeOf(request) }, "request failed");
    return sendProblem(request, reply, error);
  }
  // Fastify's own client errors: bad JSON, body too large, wrong media type.
  if (error instanceof Error && "code" in error && "statusCode" in error) {
    const { code, statusCode } = error;
    if (
      typeof code === "string" &&
      code.startsWith("FST_ERR_") &&
      typeof statusCode === "number" &&
      statusCode >= 400 &&
      statusCode < 500
    ) {
      return sendProblem(request, reply, {
        status: statusCode,
        code: snakeCase(STATUS_CODES[statusCode] ?? "bad_request"),
      });
    }
  }
  request.log.error({ err: error, route: routeOf(request) }, "unexpected error");
  return sendProblem(request, reply, { status: 500, code: "internal_error" });
}
