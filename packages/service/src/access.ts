// Who may call a route: checked for every request, before its body is read.
import {
  AuthError,
  inScope,
  mayCall,
  type Access,
  type Authenticate,
  type Principal,
  type Scope,
} from "@uplifta/auth";
import type { FastifyReply, FastifyRequest } from "fastify";
import { HttpProblem, routeOf } from "./problem.ts";

declare module "fastify" {
  interface FastifyContextConfig {
    /** Who may call this route. Every route must say. */
    access?: Access;
  }
  interface FastifyRequest {
    /** Who is calling; null on public routes, and for guests. Handlers use `principalOf`. */
    principal: Principal | null;
  }
}

const BEARER = /^Bearer ([A-Za-z0-9._-]+)$/i;

export async function checkAccess(
  request: FastifyRequest,
  reply: FastifyReply,
  authenticate: Authenticate | undefined,
): Promise<void> {
  if (request.is404) return;
  const { access } = request.routeOptions.config;
  if (access === "public") return;
  if (access === "optional" && request.headers.authorization === undefined) return;
  // Registering such a route already fails; a request must never get past it.
  if (access === undefined || authenticate === undefined) {
    throw new Error(`${routeOf(request)} cannot check its callers`);
  }

  const token = BEARER.exec(request.headers.authorization ?? "")?.[1];
  if (token === undefined) {
    void reply.header("www-authenticate", "Bearer");
    throw new HttpProblem(401, "unauthenticated");
  }
  let principal: Principal;
  try {
    principal = await authenticate(token);
  } catch (error) {
    if (!(error instanceof AuthError)) throw error;
    if (error.code === "auth_unavailable") {
      request.log.error({ err: error }, "cannot check tokens");
      throw new HttpProblem(503, error.code);
    }
    request.log.warn(
      { route: routeOf(request), code: error.code, why: error.message },
      "token refused",
    );
    void reply.header("www-authenticate", 'Bearer error="invalid_token"');
    throw new HttpProblem(401, error.code);
  }
  request.principal = principal;
  if (!mayCall(principal, access)) {
    request.log.warn(
      { route: routeOf(request), principal_type: principal.type, principal_id: principal.id },
      "caller refused",
    );
    throw new HttpProblem(403, "forbidden");
  }
}

/** Who is calling. Only for routes that are not public or optional. */
export function principalOf(request: FastifyRequest): Principal {
  if (request.principal === null) {
    throw new Error(`${routeOf(request)} is open: it may not know its caller`);
  }
  return request.principal;
}

/**
 * Admins run the platform and never approve payments (§5.4). The role alone
 * opens no such endpoint; this refuses whoever was given an approver's role too.
 * For everything that sends money out, or says that it was sent.
 */
export function refuseAdmins(caller: Principal): void {
  if (caller.type === "user" && caller.roles.includes("admin")) {
    throw new HttpProblem(403, "admins_cannot_approve", "Admins cannot approve payments.");
  }
}

/** Refuses a caller who does not work in the record's country or on its programme. */
export function requireScope(request: FastifyRequest, scope: Scope): void {
  if (!inScope(principalOf(request), scope)) throw new HttpProblem(403, "out_of_scope");
}
