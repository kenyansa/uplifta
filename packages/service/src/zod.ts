// Zod for Fastify routes. Requests are decoded with the route's schemas and
// responses encoded with them, so codecs work both ways: a handler receives
// and returns Money while the wire carries { amount_minor, currency }.
import type { FastifySerializerCompiler, FastifyTypeProvider } from "fastify";
import type { FastifySchemaCompiler } from "fastify";
import { z } from "zod";

export interface ZodTypeProvider extends FastifyTypeProvider {
  validator: this["schema"] extends z.ZodType ? z.output<this["schema"]> : unknown;
  serializer: this["schema"] extends z.ZodType ? z.output<this["schema"]> : unknown;
}

export interface FieldError {
  path: string;
  message: string;
}

function fieldErrors(error: z.ZodError): FieldError[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
}

export class RequestValidationError extends Error {
  readonly fields: readonly FieldError[];
  /** Set by Fastify: body, params, querystring or headers. */
  validationContext?: string;

  constructor(error: z.ZodError) {
    super("Request validation failed");
    this.name = "RequestValidationError";
    this.fields = fieldErrors(error);
  }
}

export const validatorCompiler: FastifySchemaCompiler<z.ZodType> =
  ({ schema }) =>
  (data: unknown) => {
    const result = schema.safeParse(data);
    return result.success
      ? { value: result.data }
      : { error: new RequestValidationError(result.error) };
  };

export const serializerCompiler: FastifySerializerCompiler<z.ZodType> =
  ({ schema, method, url, httpStatus }) =>
  (data: unknown) => {
    const result = z.safeEncode(schema, data as never);
    if (result.success) return JSON.stringify(result.data);
    // Paths only: the value that broke the schema may be PII.
    const paths = fieldErrors(result.error).map((f) => f.path || "(root)");
    throw new Error(
      `${method} ${url}: ${httpStatus ?? "response"} response breaks its schema at ${paths.join(", ")}`,
    );
  };
