// The kinds of personal data, how each is written, and who may read it (§5.5).
import type { Role, ServiceName } from "@uplifta/auth";

export const COUNTRIES = ["KE", "UG", "TZ", "MW", "BW"] as const;
export type Country = (typeof COUNTRIES)[number];

export const KINDS = [
  "phone",
  "account",
  "national_id",
  "full_name",
  "date_of_birth",
  "gps",
  /** What somebody said in a grievance (§9.2 KYB-7): it may name anyone. */
  "grievance",
  /** What somebody said of a member of staff: integrity officers alone read it (D41). */
  "allegation",
] as const;
export type Kind = (typeof KINDS)[number];

/** Kinds that are somebody's own words, not a value: never compared or looked up. */
export const TEXT_KINDS = ["grievance", "allegation"] as const;
export const isTextKind = (kind: Kind): boolean => (TEXT_KINDS as readonly string[]).includes(kind);
/** At most this long: a USSD screen, or three text messages. */
export const TEXT_MAX = 480;
const VALUE_MAX = 200;

/** Kinds that can be looked up: the ones duplicates are found by (§9.2 KYB-5). */
export const LOOKUP_KINDS = ["phone", "account", "national_id"] as const;
export const isLookupKind = (kind: Kind): boolean =>
  (LOOKUP_KINDS as readonly string[]).includes(kind);

interface Readers {
  services: readonly ServiceName[];
  /** Staff, each time with a reason. */
  users: readonly Role[];
}

/**
 * Who may read what. Anyone not named is refused. Verifiers check an identity
 * and call people back; risk analysts look into fraud; a field officer may see
 * whom they are to visit. Finance, auditors and admins need none of it.
 */
export const READERS: Readonly<Record<Kind, Readers>> = {
  phone: { services: ["payout-svc", "notify-svc"], users: ["verifier", "risk_analyst"] },
  account: { services: ["payout-svc"], users: ["risk_analyst"] },
  national_id: { services: [], users: ["verifier", "risk_analyst"] },
  full_name: { services: [], users: ["verifier", "risk_analyst", "field_officer"] },
  date_of_birth: { services: [], users: ["verifier", "risk_analyst"] },
  gps: { services: [], users: ["verifier", "risk_analyst", "field_officer"] },
  grievance: { services: [], users: ["verifier", "risk_analyst"] },
  allegation: { services: [], users: ["integrity_officer"] },
};

/** Mobile numbers: country code, then what follows it. */
const PHONES: Record<Country, { code: string; local: RegExp }> = {
  KE: { code: "254", local: /^[17]\d{8}$/ },
  UG: { code: "256", local: /^7\d{8}$/ },
  TZ: { code: "255", local: /^[67]\d{8}$/ },
  MW: { code: "265", local: /^[89]\d{8}$/ },
  BW: { code: "267", local: /^7\d{7}$/ },
};

const NATIONAL_IDS: Record<Country, RegExp> = {
  KE: /^\d{7,9}$/,
  UG: /^C[MF][0-9A-Z]{12}$/,
  TZ: /^\d{20}$/,
  MW: /^[0-9A-Z]{8}$/,
  BW: /^\d{9}$/,
};

function phone(typed: string, country: Country): string | undefined {
  const { code, local } = PHONES[country];
  const digits = typed.replace(/[\s().-]/g, "").replace(/^(?:\+|00)/, "");
  const candidates = [
    digits.startsWith(code) ? digits.slice(code.length) : "",
    digits.replace(/^0/, ""),
  ];
  const found = candidates.find((rest) => local.test(rest));
  return found === undefined ? undefined : `+${code}${found}`;
}

function date(typed: string): string | undefined {
  const text = typed.trim();
  const parsed = new Date(`${text}T00:00:00Z`);
  const real = !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text;
  return real && text >= "1900-01-01" && parsed.getTime() <= Date.now() ? text : undefined;
}

function gps(typed: string): string | undefined {
  const match = /^\s*(-?\d{1,2}(?:\.\d{1,15})?)\s*,\s*(-?\d{1,3}(?:\.\d{1,15})?)\s*$/.exec(typed);
  const [lat, lng] = [Number(match?.[1] ?? NaN), Number(match?.[2] ?? NaN)];
  if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return undefined;
  // Six decimals are about ten centimetres.
  return `${lat.toFixed(6)},${lng.toFixed(6)}`;
}

const compact = (typed: string) => typed.replace(/[\s-]/g, "").toUpperCase();

/**
 * The one way a value is written, so that equal values are found to be equal.
 * Undefined if it is not such a value at all.
 */
export function normalise(kind: Kind, typed: string, country: Country): string | undefined {
  if (isTextKind(kind)) {
    const text = typed.normalize("NFC").trim().replace(/\s+/g, " ");
    return text !== "" && text.length <= TEXT_MAX && !/\p{Cc}/u.test(text) ? text : undefined;
  }
  if (typed.length > VALUE_MAX) return undefined;
  switch (kind) {
    case "phone":
      return phone(typed, country);
    case "national_id": {
      const id = compact(typed);
      return NATIONAL_IDS[country].test(id) ? id : undefined;
    }
    case "account": {
      const account = compact(typed);
      return /^[0-9A-Z]{5,34}$/.test(account) ? account : undefined;
    }
    case "full_name": {
      const name = typed.normalize("NFC").trim().replace(/\s+/g, " ");
      return /\p{L}/u.test(name) && !/\p{Cc}/u.test(name) ? name : undefined;
    }
    case "date_of_birth":
      return date(typed);
    case "gps":
      return gps(typed);
    case "grievance":
    case "allegation":
      return undefined;
  }
}

/**
 * What the blind index is made from. A phone number is one in the world; ID
 * and account numbers repeat in other countries.
 */
export const lookupInput = (kind: Kind, value: string, country: Country): string =>
  `value:${kind}:${kind === "phone" ? "" : country}:${value}`;
