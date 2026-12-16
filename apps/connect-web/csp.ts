// What the website's pages may load and talk to. A donor's token is in the
// page's memory, so no script may run but ours and PayPal's card fields,
// which PayPal only supports from its own servers (§5.4, ADR-0006).
const PAYPAL = ["https://www.paypal.com", "https://www.sandbox.paypal.com"];
const PAYPAL_FILES = "https://www.paypalobjects.com";

export function contentSecurityPolicy(): string {
  const rules: Record<string, string[]> = {
    "default-src": ["'self'"],
    "script-src": ["'self'", ...PAYPAL, PAYPAL_FILES],
    // PayPal's fields set styles on the page. Styles cannot read the token.
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", ...PAYPAL, PAYPAL_FILES],
    "font-src": ["'self'"],
    "connect-src": ["'self'", ...PAYPAL],
    // The card fields, and the bank's own 3-D Secure page inside PayPal's.
    "frame-src": PAYPAL,
    "object-src": ["'none'"],
    "base-uri": ["'none'"],
    "form-action": ["'self'"],
  };
  return Object.entries(rules)
    .map(([name, sources]) => `${name} ${sources.join(" ")}`)
    .join("; ");
}

/** For whatever serves the built site. `frame-ancestors` works only as a header. */
export const HEADERS = {
  "content-security-policy": `${contentSecurityPolicy()}; frame-ancestors 'none'`,
  "x-content-type-options": "nosniff",
  // A gift's address names it, and a guest's gift can be seen by it.
  "referrer-policy": "no-referrer",
  "permissions-policy": "camera=(), geolocation=(), microphone=()",
};
