// What the vault will take, checked while the officer is still at the door:
// a mistake found when the records are sent, days later, means another visit.
// The vault decides; a test compares these with its rules (§5.5).
export type Country = "KE" | "UG" | "TZ" | "MW" | "BW";

const NATIONAL_IDS: Record<Country, RegExp> = {
  KE: /^\d{7,9}$/,
  UG: /^C[MF][0-9A-Z]{12}$/,
  TZ: /^\d{20}$/,
  MW: /^[0-9A-Z]{8}$/,
  BW: /^\d{9}$/,
};

export const isNationalId = (typed: string, country: Country): boolean =>
  NATIONAL_IDS[country].test(typed.replace(/[\s-]/g, "").toUpperCase());

export function isName(typed: string): boolean {
  const name = typed.trim().replace(/\s+/g, " ");
  return name.length >= 2 && name.length <= 200 && /\p{L}/u.test(name) && !/\p{Cc}/u.test(name);
}

export function isBirthDate(typed: string, now = Date.now()): boolean {
  const parsed = new Date(`${typed}T00:00:00Z`);
  const real = !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === typed;
  return real && typed >= "1900-01-01" && parsed.getTime() <= now;
}

export const isHouseholdSize = (typed: string): boolean =>
  /^\d{1,2}$/.test(typed.trim()) && Number(typed) >= 1 && Number(typed) <= 50;
