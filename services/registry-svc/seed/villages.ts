// The demo's census: 500 made-up households in the two programmes, some of
// them enrolled. A few are duplicates, and one officer has made up five
// families to be paid on one phone. Nothing here says so to the services:
// they have to find it themselves (§9.2 KYB-5, §9.4).
import type { PayoutCountry, Rail } from "@uplifta/contracts";
import { gridDisk, latLngToCell } from "h3-js";
import type { Area } from "../src/places.ts";
import { DEMO, seedId } from "./people.ts";

export interface Enrollment {
  nationalId: string;
  dateOfBirth: string;
  phone: string;
  rail: Rail;
  agentId: string;
  /** Hours, UTC, on the day before the seed runs. */
  hour: number;
  /** The mock ID register knows them, and the phone is in their name. */
  registered: boolean;
}
export interface Household {
  /** Of whoever is paid for it. */
  id: string;
  fullName: string;
  place: string;
  members: number;
  officer: string;
  enrollment: Enrollment | null;
}
export interface Village {
  programmeId: string;
  country: PayoutCountry;
  language: string;
  area: Area;
  households: Household[];
  /** Enrolled after everybody else, in this order, so that there is somebody to find. */
  planted: Household[];
}

/** The demo's field officer, as Keycloak knows them (infra/keycloak/uplifta-realm.json). */
export const DEMO_OFFICER = "00850ab3-b1ed-40a0-b4c2-e5b78bf2f579";
export const DISHONEST_OFFICER = "officer-siaya-4";

const FIRST = [
  ...["Grace", "Peter", "Mary", "John", "Esther", "David", "Rose", "Samuel", "Lucy", "Joseph"],
  ...["Agnes", "Moses", "Florence", "Daniel", "Beatrice", "Isaac", "Joyce", "Patrick", "Violet"],
  "Charles",
];
const LAST_KE = [
  ...["Akoth", "Omondi", "Adongo", "Opiyo", "Awuor", "Ouma", "Nyambura", "Kiprono", "Were"],
  ...["Barasa", "Mutua", "Juma", "Simiyu", "Chebet", "Lagat", "Oduor", "Wekesa", "Ragot", "Genga"],
];
const LAST_MW = [
  ...["Kamanga", "Mwale", "Gondwe", "Tembo", "Zulu", "Jere", "Kalua", "Soko", "Lungu"],
  ...["Moyo", "Hara", "Dzimbiri", "Fulu"],
];

interface Plan {
  demo: (typeof DEMO)[number] | undefined;
  language: string;
  areaName: string;
  centre: readonly [number, number];
  count: number;
  lastNames: readonly string[];
  officers: readonly string[];
  agents: readonly string[];
  rail: Rail;
  phone: (n: number) => string;
  nationalId: (n: number) => string;
}

/** Everybody a kilometre or less from the next, within about four of the middle. */
function placeOf([lat, lng]: readonly [number, number], n: number, count: number): string {
  const far = 0.035 * Math.sqrt((n + 0.5) / count);
  const turn = n * 2.399963;
  return [lat + far * Math.sin(turn), lng + far * Math.cos(turn)]
    .map((degrees) => degrees.toFixed(6))
    .join(",");
}

/** One household in so many was enrolled as well as counted. */
const ENROLLED_EVERY = 6;

function village(plan: Plan): Village {
  const { demo, language, centre, count, lastNames, officers, agents, rail } = plan;
  if (demo === undefined) throw new Error("the demo has no such programme");
  const { id: programmeId, country } = demo.programme;
  const households = Array.from({ length: count }, (_, n): Household => {
    const block = Math.floor(n / ENROLLED_EVERY);
    const first = FIRST[n % FIRST.length] ?? "";
    // Every name once: the last names shift by one each time the first ones start again.
    const last = lastNames[(n + Math.floor(n / FIRST.length)) % lastNames.length] ?? "";
    return {
      id: seedId(`household:${country}:${String(n)}`),
      fullName: `${first} ${last}`,
      place: placeOf(centre, n, count),
      members: 2 + ((n * 5) % 8),
      officer: officers[block % officers.length] ?? "",
      enrollment:
        n % ENROLLED_EVERY !== 0
          ? null
          : {
              nationalId: plan.nationalId(n),
              // Eleven months and more between any two, over fifty years.
              dateOfBirth: bornOn(n / ENROLLED_EVERY),
              phone: plan.phone(n),
              rail,
              // By turns, so that no officer sends everybody to one agent.
              agentId: agents[Math.floor(block / officers.length) % agents.length] ?? "",
              hour: 6 + (block % 8),
              registered: true,
            },
    };
  });
  return {
    programmeId,
    country,
    language,
    area: {
      id: seedId(`area:${country}`),
      programmeId,
      name: plan.areaName,
      cells: gridDisk(latLngToCell(centre[0], centre[1], 7), 2),
    },
    households,
    planted: [],
  };
}

function bornOn(n: number): string {
  const day = (n * 7919) % 18_000;
  return new Date(Date.UTC(1950, 0, 1 + day)).toISOString().slice(0, 10);
}

const [siayaDemo, malawiDemo] = DEMO;
const SIAYA_CENTRE = [0.0607, 34.2881] as const;
const NSANJE_CENTRE = [-16.92, 35.262] as const;
const HONEST_KE = [DEMO_OFFICER, "officer-siaya-2", "officer-siaya-3"];

const siaya = village({
  demo: siayaDemo,
  language: "sw",
  areaName: "Siaya township",
  centre: SIAYA_CENTRE,
  count: 331,
  lastNames: LAST_KE,
  officers: HONEST_KE,
  agents: ["agent-ke-siaya-1", "agent-ke-siaya-2"],
  rail: "mpesa-ke",
  phone: (n) => `01991${String(n).padStart(5, "0")}`,
  nationalId: (n) => String(991_000_001 + n),
});
const nsanje = village({
  demo: malawiDemo,
  language: "ny",
  areaName: "Nsanje boma",
  centre: NSANJE_CENTRE,
  count: 159,
  lastNames: LAST_MW,
  officers: ["officer-nsanje-1", "officer-nsanje-2"],
  agents: ["agent-mw-nsanje-1", "agent-mw-nsanje-2"],
  rail: "airtel-mw",
  phone: (n) => `08001${String(n).padStart(5, "0")}`,
  nationalId: (n) => `ZY${String(n).padStart(6, "0")}`,
});

/** Somebody enrolled before, who comes again somewhere else. */
function again(
  of: Village,
  label: string,
  original: { nationalId: string; dateOfBirth: string; phone: string; agentId: string },
  as: { fullName: string; place: string } & Partial<Enrollment>,
): Household {
  const { fullName, place, ...changed } = as;
  return {
    id: seedId(`planted:${label}`),
    fullName,
    place,
    members: 4,
    officer: of.households[ENROLLED_EVERY]?.officer ?? "",
    enrollment: {
      nationalId: original.nationalId,
      dateOfBirth: original.dateOfBirth,
      phone: original.phone,
      rail: of.country === "KE" ? "mpesa-ke" : "airtel-mw",
      agentId: original.agentId,
      hour: 9,
      registered: false,
      ...changed,
    },
  };
}
function enrolledIn(of: Village, nth: number): { fullName: string } & Enrollment {
  const found = of.households[nth * ENROLLED_EVERY];
  const enrollment = found?.enrollment ?? null;
  if (found === undefined || enrollment === null) throw new Error("nobody was enrolled there");
  return { fullName: found.fullName, ...enrollment };
}
const backwards = (name: string) => name.split(" ").reverse().join(" ");
const dayAndMonthSwapped = (date: string) => {
  const [year = "", month = "", day = ""] = date.split("-");
  return `${year}-${day}-${month}`;
};

const approved = siayaDemo?.people[4];
if (approved === undefined) throw new Error("the demo has nobody to come twice");
const twiceKe = enrolledIn(siaya, 7);
const sharerKe = enrolledIn(siaya, 11);
const twiceMw = enrolledIn(nsanje, 5);
/** Born on one of the first twelve days of a month, so that the two can be mixed up. */
const misreadKe = siaya.households
  .map(({ fullName, enrollment }) => ({ fullName, enrollment }))
  .find(
    ({ fullName, enrollment }) =>
      enrollment !== null &&
      fullName !== twiceKe.fullName &&
      Number(enrollment.dateOfBirth.slice(8)) <= 12 &&
      enrollment.dateOfBirth.slice(5, 7) !== enrollment.dateOfBirth.slice(8),
  );
const misread = misreadKe?.enrollment ?? null;
if (misreadKe === undefined || misread === null) {
  throw new Error("nobody has a birth date to misread");
}

siaya.planted.push(
  // Approved already, and enrolled again with the same ID card.
  again(siaya, "same-id", approved, {
    fullName: approved.fullName,
    place: placeOf(SIAYA_CENTRE, 400, 500),
    phone: "0199190001",
  }),
  // The same person with their names the other way round and another ID number.
  again(siaya, "names-turned", twiceKe, {
    fullName: backwards(twiceKe.fullName),
    place: placeOf(SIAYA_CENTRE, 410, 500),
    nationalId: "991900002",
    phone: "0199190002",
  }),
  // Written down wrongly: a letter missing, and day and month swapped.
  again(siaya, "misspelt", misread, {
    fullName: misreadKe.fullName.slice(0, -1),
    place: placeOf(SIAYA_CENTRE, 420, 500),
    nationalId: "991900003",
    dateOfBirth: dayAndMonthSwapped(misread.dateOfBirth),
    phone: "0199190003",
  }),
  // Two families and one phone. It happens honestly: a person looks.
  again(siaya, "same-phone", sharerKe, {
    fullName: "Winfred Nasimiyu",
    place: placeOf(SIAYA_CENTRE, 430, 500),
    nationalId: "991900004",
    dateOfBirth: "2001-08-17",
  }),
  // The insider: five families who do not exist, enrolled at night from one
  // spot, all to be paid on one phone through one agent.
  ...["Hellen Kwamboka", "Zipporah Mumbua", "Truphena Jelimo", "Naomi Wanjala", "Quinter Pala"].map(
    (fullName, n): Household => ({
      id: seedId(`planted:ghost:${String(n)}`),
      fullName,
      place: "0.048213,34.301377",
      members: 8,
      officer: DISHONEST_OFFICER,
      enrollment: {
        nationalId: String(991_910_001 + n),
        dateOfBirth: `${String(1961 + n * 8)}-0${String(n + 2)}-1${String(n + 3)}`,
        phone: "0199199999",
        rail: "mpesa-ke",
        agentId: "agent-ke-siaya-3",
        hour: 20,
        registered: false,
      },
    }),
  ),
);
nsanje.planted.push(
  again(nsanje, "names-turned-mw", twiceMw, {
    fullName: backwards(twiceMw.fullName),
    place: placeOf(NSANJE_CENTRE, 410, 500),
    nationalId: "ZY900001",
    phone: "0800190001",
  }),
);

export const VILLAGES: readonly Village[] = [siaya, nsanje];
