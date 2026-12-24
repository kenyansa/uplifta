// What the AWS demo's commands agree on (PLAN 5.2). Pure functions only.

export const PARAMETERS = "/uplifta/demo";
export const APPS = ["connect", "admin", "field"] as const;
export type App = (typeof APPS)[number];

/**
 * What `npm run aws:secrets` copies from .env: sandbox keys, and what the demo
 * users sign in with, so that `npm run token -- code` works for AWS too. All
 * other secrets are made on the instance and never leave it.
 */
export const SHARED_SECRETS = [
  "DEMO_USER_PASSWORD",
  "DEMO_USER_OTP_SECRET",
  "PAYPAL_CLIENT_ID",
  "PAYPAL_CLIENT_SECRET",
  "DARAJA_CONSUMER_KEY",
  "DARAJA_CONSUMER_SECRET",
  "DARAJA_SHORTCODE",
  "DARAJA_PASSKEY",
  "DARAJA_INITIATOR_NAME",
  "DARAJA_INITIATOR_PASSWORD",
  "DARAJA_B2C_SHORTCODE",
  "MTN_MOMO_DISBURSEMENT_SUBSCRIPTION_KEY",
  "MTN_MOMO_API_USER",
  "MTN_MOMO_API_KEY",
  "VODACOM_MPESA_API_KEY",
  "VODACOM_MPESA_PUBLIC_KEY",
  "AFRICASTALKING_USERNAME",
  "AFRICASTALKING_API_KEY",
  "SMS_PROVIDER",
  "SMS_SANDBOX_PHONE",
  "BENEFICIARY_USSD_CODE",
  "BENEFICIARY_HELP_NUMBER",
  "PAYOUT_SANDBOXES",
] as const;

/** donation-svc does not start without these. */
export const NEEDED_SECRETS = [
  "DEMO_USER_PASSWORD",
  "DEMO_USER_OTP_SECRET",
  "PAYPAL_CLIENT_ID",
  "PAYPAL_CLIENT_SECRET",
  "DARAJA_CONSUMER_KEY",
  "DARAJA_CONSUMER_SECRET",
  "DARAJA_SHORTCODE",
  "DARAJA_PASSKEY",
] as const satisfies readonly (typeof SHARED_SECRETS)[number][];

/** `/uplifta/demo/config/connect-url` -> `connect-url`. */
export const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The .env settings that differ on the instance, from what Terraform wrote down. */
export function settingsFrom(
  parameters: readonly (readonly [string, string])[],
  chain: string,
): Record<string, string> {
  const config = new Map<string, string>();
  const secrets: Record<string, string> = {};
  const shared: ReadonlySet<string> = new Set(SHARED_SECRETS);
  for (const [path, value] of parameters) {
    const name = nameOf(path);
    if (path === `${PARAMETERS}/config/${name}`) config.set(name, value);
    else if (path === `${PARAMETERS}/secret/${name}` && shared.has(name)) secrets[name] = value;
    else throw new Error(`Unknown parameter ${path}`);
  }
  const get = (name: string) => {
    const value = config.get(name) ?? "";
    if (value === "") throw new Error(`Terraform did not write down ${name}`);
    return value;
  };
  const [connect, admin, field, auth] = [
    get("connect-url"),
    get("admin-url"),
    get("field-url"),
    get("auth-url"),
  ];
  return {
    ...secrets,
    CONNECT_URL: connect,
    ADMIN_URL: admin,
    FIELD_URL: field,
    AUTH_URL: auth,
    AUTH_ISSUER: `${auth}/realms/uplifta`,
    // Straight to Keycloak: the way through CloudFront is longer and may be closed.
    AUTH_JWKS_URL: "http://127.0.0.1:8180/realms/uplifta/protocol/openid-connect/certs",
    CORS_ORIGINS: [connect, admin, field].join(","),
    // Caddy, and CloudFront's address in our network (network.tf).
    TRUSTED_PROXIES: "127.0.0.1,10.20.0.0/24",
    PUBLIC_CALLBACK_BASE_URL: connect,
    AUDIT_ANCHOR_BUCKET: get("anchor-bucket"),
    AUDIT_ANCHOR_PREFIX: chain,
  };
}

const TYPES: Record<string, string> = {
  css: "text/css; charset=utf-8",
  html: "text/html; charset=utf-8",
  ico: "image/x-icon",
  js: "text/javascript; charset=utf-8",
  json: "application/json",
  png: "image/png",
  svg: "image/svg+xml",
  txt: "text/plain; charset=utf-8",
  webmanifest: "application/manifest+json",
  woff2: "font/woff2",
};

/**
 * Pages that only an awake demo may show. They are uploaded under another name
 * and copied to their own by `aws:up`, in this order. The field app's worker is
 * last: when it changes it takes in index.html, which must not be the "asleep"
 * page then.
 */
export const AWAKE = [
  { page: "index.html", keptAs: "app.html" },
  { page: "sw.js", keptAs: "app-sw.js" },
] as const;

/** How one built file is stored. Files in assets/ carry their hash in their name. */
export function upload(file: string): { key: string; type: string; cache: string } {
  const type = TYPES[file.slice(file.lastIndexOf(".") + 1)];
  if (type === undefined)
    throw new Error(`What type is ${file}? Add it to scripts/lib/aws-demo.ts`);
  return {
    key: AWAKE.find(({ page }) => page === file)?.keptAs ?? file,
    type,
    cache: file.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
  };
}
