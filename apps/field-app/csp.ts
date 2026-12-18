// What Field's pages may load and talk to: only our own files, the gateway
// behind /api, and the server officers sign in with. `blob:` is for showing a
// photo or a recording that was just made, out of the encrypted store.
export function contentSecurityPolicy(issuer: string): string {
  const rules: Record<string, string[]> = {
    "default-src": ["'none'"],
    "script-src": ["'self'"],
    "style-src": ["'self'"],
    "img-src": ["'self'", "blob:"],
    "media-src": ["blob:"],
    "font-src": ["'self'"],
    "connect-src": ["'self'", new URL(issuer).origin],
    "manifest-src": ["'self'"],
    "worker-src": ["'self'"],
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
  "permissions-policy": "camera=(self), geolocation=(self), microphone=(self)",
});
