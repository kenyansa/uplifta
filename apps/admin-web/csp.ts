// What Admin's pages may load and talk to. A staff member's token is in the
// page's memory, so no script may run but ours (§5.4, ADR-0006). The only
// other server it talks to is the one staff sign in with.
export function contentSecurityPolicy(issuer: string): string {
  const rules: Record<string, string[]> = {
    "default-src": ["'none'"],
    "script-src": ["'self'"],
    "style-src": ["'self'"],
    // blob: for a photo or recording the vault gave this page, to a person who gave a reason.
    "img-src": ["'self'", "blob:"],
    "media-src": ["blob:"],
    "font-src": ["'self'"],
    "connect-src": ["'self'", new URL(issuer).origin],
    "base-uri": ["'none'"],
    "form-action": ["'self'"],
  };
  return Object.entries(rules)
    .map(([name, sources]) => `${name} ${sources.join(" ")}`)
    .join("; ");
}

/** For whatever serves the built app. `frame-ancestors` works only as a header. */
export const headersFor = (issuer: string) => ({
  "content-security-policy": `${contentSecurityPolicy(issuer)}; frame-ancestors 'none'`,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), geolocation=(), microphone=()",
});
