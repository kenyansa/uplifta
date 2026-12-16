// Passes a checked request on to a service, and its answer back. Headers are
// passed by name, in both directions: what is not listed stays behind, the
// caller's own token first of all.
import { CLIENT_NETWORK } from "@uplifta/auth";
import { HttpProblem } from "@uplifta/service";
import type { StoredResponse } from "@uplifta/idempotency";
import type { FastifyRequest } from "fastify";
import { networkOf } from "./rate-limit.ts";
import { DEFAULT_TIMEOUT_MS, type ProxyRoute } from "./routes.ts";

const REQUEST_HEADERS = ["accept", "accept-language", "content-type", "idempotency-key"] as const;
const RESPONSE_HEADERS = ["content-type", "location", "retry-after"] as const;

/** The service's path for this request: params filled in, query string as it came. */
export function upstreamPath(route: ProxyRoute, request: FastifyRequest): string {
  const params = request.params as Record<string, string>;
  const path = route.upstream.replace(/:(\w+)/g, (_, name: string) => {
    const value = params[name] ?? "";
    // Encoding leaves dots alone, and a URL with ".." in it means another endpoint.
    if (value === "" || value === "." || value === "..") throw new HttpProblem(404, "not_found");
    return encodeURIComponent(value);
  });
  const query = request.url.indexOf("?");
  return query === -1 ? path : path + request.url.slice(query);
}

export interface Forward {
  route: ProxyRoute;
  baseUrl: string;
  path: string;
  request: FastifyRequest;
  /** The user context, or the gateway's own token. */
  token: string;
}

export async function forward(options: Forward): Promise<StoredResponse> {
  const { route, baseUrl, path, request, token } = options;
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    "x-request-id": request.id,
  };
  const passedOn = [
    ...REQUEST_HEADERS,
    ...(route.webhook ?? []),
    ...(route.session === true ? ["cookie"] : []),
  ];
  for (const name of passedOn) {
    const value = request.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  if (route.clientNetwork === true) headers[CLIENT_NETWORK] = networkOf(request.ip);
  const body = request.body as Buffer | null | undefined;

  let response: Response;
  let content: Uint8Array;
  try {
    response = await fetch(baseUrl + path, {
      method: route.method,
      headers,
      redirect: "manual",
      ...(body === null || body === undefined ? {} : { body: new Uint8Array(body) }),
      signal: AbortSignal.timeout(route.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    content = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    request.log.error({ err: error, upstream: route.service }, "service did not answer");
    // Either way it may have done the work: see the README on repeating.
    throw error instanceof Error && error.name === "TimeoutError"
      ? new HttpProblem(504, "service_timeout")
      : new HttpProblem(502, "service_unavailable");
  }
  if (response.status === 401) {
    // It refused the gateway's token, not the user's. Passed on, a 401 would
    // send the user to sign in again for nothing.
    request.log.error({ upstream: route.service }, "service refused the gateway's token");
    throw new HttpProblem(502, "service_unavailable");
  }
  const passed: Record<string, string> = {};
  for (const name of RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) passed[name] = value;
  }
  if (route.session === true) {
    const cookie = response.headers.getSetCookie()[0];
    if (cookie !== undefined) passed["set-cookie"] = cookie;
  }
  return { status: response.status, headers: passed, body: content };
}
