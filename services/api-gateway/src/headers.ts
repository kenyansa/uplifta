import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * For an API that browsers call but never show: nothing in a response may
 * run, load or be framed. The web apps' own pages get their policy where they
 * are served.
 */
const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-site",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  // Balances, names, receipts: no shared cache may keep them.
  "cache-control": "no-store",
};

const PREFLIGHT = {
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE",
  "access-control-allow-headers": "authorization, content-type, idempotency-key, x-request-id",
  "access-control-max-age": "600",
};

/**
 * Sets security headers, and lets the web apps' origins read responses.
 * Cookies are never allowed across origins. The only one is the donors' session,
 * which just the sign-in routes see, and only from the web apps' own pages. True if the request
 * was a preflight and is now answered.
 */
export function setHeaders(
  request: FastifyRequest,
  reply: FastifyReply,
  origins: ReadonlySet<string>,
): boolean {
  void reply.headers(SECURITY_HEADERS).header("vary", "Origin");
  const { origin } = request.headers;
  const allowed = origin !== undefined && origins.has(origin);
  if (allowed) {
    void reply.headers({
      "access-control-allow-origin": origin,
      "access-control-expose-headers": "x-request-id, retry-after, idempotency-replayed",
    });
  }
  const preflight =
    request.method === "OPTIONS" && request.headers["access-control-request-method"] !== undefined;
  if (!preflight) return false;
  if (allowed) void reply.headers(PREFLIGHT);
  void reply.code(204).send();
  return true;
}
