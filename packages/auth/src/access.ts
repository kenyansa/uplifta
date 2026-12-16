// What a caller may do. Two questions, asked separately: may this role or
// service call the endpoint at all, and may this person touch this record's
// country and programme?
import { ALL, type Principal, type Role, type ServiceName } from "./principal.ts";

/**
 * Who may call an endpoint. Anyone not named is refused. No role includes
 * another: an admin who is not named is refused too.
 *
 * "public" looks at no token. "optional" is for guests and signed-in users
 * alike: no token is fine, but one that is sent must be good.
 */
export type Access =
  | "public"
  | "optional"
  | { readonly users?: readonly Role[]; readonly services?: readonly ServiceName[] };

export function mayCall(principal: Principal, access: Access): boolean {
  if (access === "public" || access === "optional") return true;
  return principal.type === "service"
    ? (access.services?.includes(principal.id) ?? false)
    : principal.roles.some((role) => access.users?.includes(role) ?? false);
}

/** Where a record belongs. Give both when it has both. */
export type Scope =
  | { readonly country: string; readonly programmeId?: string }
  | { readonly country?: string; readonly programmeId: string };

const covers = (allowed: readonly string[], wanted: string | undefined) =>
  wanted === undefined || allowed.includes(ALL) || allowed.includes(wanted);

/**
 * True if the caller works in the record's country and on its programme.
 * Services have no scope of their own: which endpoints they may call is the
 * whole check.
 */
export function inScope(principal: Principal, scope: Scope): boolean {
  if (principal.type === "service") return true;
  return (
    covers(principal.countries, scope.country) && covers(principal.programmes, scope.programmeId)
  );
}
