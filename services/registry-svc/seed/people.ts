// Made-up people for the demo. Names are put together by chance from common
// ones. Phone and ID numbers are from ranges that, as far as is published,
// nobody has been given: 019 in Kenya, 080 in Malawi, and IDs far above those
// in use. One Kenyan has Safaricom's own test number, so that the demo can
// pay somebody in its sandbox (docs/sandboxes.md).
import { createHash } from "node:crypto";
import type { PayoutCountry, Rail } from "@uplifta/contracts";
import { money } from "@uplifta/money";
import type { Status } from "../src/beneficiaries.ts";
import type { NewCycle, NewProgramme } from "../src/programmes.ts";

/** The same id every time for the same label, so seeding twice adds nothing. */
export function seedId(label: string): string {
  const time = Date.UTC(2026, 11, 1).toString(16).padStart(12, "0");
  const hash = createHash("sha256").update(`uplifta-demo:${label}`).digest("hex");
  return [
    time.slice(0, 8),
    time.slice(8),
    `7${hash.slice(0, 3)}`,
    `a${hash.slice(3, 6)}`,
    hash.slice(6, 18),
  ].join("-");
}

export interface Person {
  id: string;
  status: Status;
  language: string;
  fullName: string;
  nationalId: string;
  dateOfBirth: string;
  phone: string;
  rail: Rail;
  agentId: string;
}

interface Place {
  country: PayoutCountry;
  language: string;
  firstNames: readonly string[];
  lastNames: readonly string[];
  rails: readonly Rail[];
  phone: (n: number) => string;
  nationalId: (n: number) => string;
  agents: readonly string[];
}

const SAFARICOM_TEST_NUMBER = "254708374149";

const SIAYA: Place = {
  country: "KE",
  language: "sw",
  firstNames: ["Achieng", "Otieno", "Akinyi", "Ochieng", "Atieno", "Onyango", "Adhiambo"],
  lastNames: ["Odhiambo", "Awino", "Owuor", "Anyango", "Okoth", "Auma"],
  rails: ["mpesa-ke", "mpesa-ke", "airtel-ke"],
  phone: (n) => (n === 0 ? SAFARICOM_TEST_NUMBER : `019900${String(n).padStart(4, "0")}`),
  nationalId: (n) => String(990_000_001 + n),
  agents: ["agent-ke-siaya-1", "agent-ke-siaya-2"],
};
const MALAWI: Place = {
  country: "MW",
  language: "ny",
  firstNames: ["Chikondi", "Thoko", "Mphatso", "Limbani", "Tadala", "Kondwani", "Chisomo"],
  lastNames: ["Banda", "Phiri", "Mbewe", "Chirwa", "Nyirenda"],
  rails: ["airtel-mw", "mpamba-mw"],
  phone: (n) => `080000${String(n).padStart(4, "0")}`,
  nationalId: (n) => `ZZ${String(n).padStart(6, "0")}`,
  agents: ["agent-mw-nsanje-1"],
};

/** Most are approved. The others must never turn up among those to pay. */
function people(place: Place, approved: number, others: readonly Status[]): Person[] {
  return Array.from({ length: approved + others.length }, (_, n) => {
    const pick = <T>(list: readonly T[], step: number): T =>
      list[Math.floor(n / step) % list.length] as T;
    return {
      id: seedId(`${place.country}:${String(n)}`),
      status: others[n - approved] ?? "approved",
      language: place.language,
      fullName: `${pick(place.firstNames, 1)} ${pick(place.lastNames, place.firstNames.length)}`,
      nationalId: place.nationalId(n),
      dateOfBirth: new Date(Date.UTC(1950 + ((n * 7) % 50), (n * 5) % 12, 1 + ((n * 11) % 28)))
        .toISOString()
        .slice(0, 10),
      phone: place.phone(n),
      rail: pick(place.rails, 1),
      agentId: pick(place.agents, 1),
    };
  });
}

export interface SeededProgramme {
  programme: NewProgramme;
  cycle: NewCycle;
  people: Person[];
}

const kenya = seedId("programme:siaya");
const malawi = seedId("programme:malawi-emergency");

/** The two programmes of the demo story (§15). */
export const DEMO: readonly SeededProgramme[] = [
  {
    programme: { id: kenya, name: "Kenya – Siaya pilot", country: "KE" },
    cycle: {
      id: seedId("cycle:siaya:1"),
      programmeId: kenya,
      name: "January 2027",
      amount: money(300_000n, "KES"),
      payOn: "2027-01-15",
    },
    people: people(SIAYA, 30, ["verified", "enrolled", "on_hold", "flagged"]),
  },
  {
    programme: { id: malawi, name: "Malawi – Emergency response", country: "MW" },
    cycle: {
      id: seedId("cycle:malawi-emergency:1"),
      programmeId: malawi,
      name: "First transfer",
      amount: money(5_000_000n, "MWK"),
      payOn: "2027-01-08",
    },
    people: people(MALAWI, 20, ["verified", "on_hold", "withdrawn"]),
  },
];
