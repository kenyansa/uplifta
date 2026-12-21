// What points to fraud (spec §9.4), and how much each thing counts. One alone
// is seldom enough: a village can have one agent, and officers work late.
import type { PayoutCountry } from "@uplifta/contracts";

export interface Signal {
  name: string;
  /** What it adds. The sum, at most 100, is compared with the programme's threshold. */
  score: number;
  /** The beneficiaries it is about. */
  people: string[];
}
export const scoreOf = (signals: readonly Signal[]): number =>
  Math.min(
    100,
    signals.reduce((sum, { score }) => sum + score, 0),
  );

/** Until a risk analyst sets others for a programme. */
export const USUAL = { caseFrom: 60, holdFrom: 50 } as const;

export interface EnrolledPerson {
  id: string;
  country: PayoutCountry;
  enrolledAt: Date;
  /** By the phone's clock set right. Null: not from a phone. */
  recordedAt: Date | null;
  samePoint: readonly string[];
  /** Others with the same photo. */
  samePhoto: readonly string[];
  /** Null: no payout number yet. */
  agentId: string | null;
  sharedWith: readonly string[];
}

/** Officers are looked at over this time. */
export const WINDOW_DAYS = 30;
export const LIMITS = {
  /** An honest day, house to house, is 15 to 25. */
  enrollmentsInDay: 40,
  /** Homes have a place each. Two can be a slip of the finger. */
  atOnePoint: 3,
  oddHours: 3,
  sharedNumbers: 3,
  /** Of at least this many, nearly all with one agent. */
  withOneAgent: 5,
  oneAgentShare: 0.9,
} as const;

/** None of these countries changes its clocks. */
const UTC_OFFSET: Record<PayoutCountry, number> = { KE: 3, UG: 3, TZ: 3, MW: 2, BW: 2 };
/** From nine in the evening to five in the morning, there. */
export function atOddHour(at: Date, country: PayoutCountry): boolean {
  const hour = (at.getUTCHours() + UTC_OFFSET[country]) % 24;
  return hour >= 21 || hour < 5;
}

const DAY_MS = 24 * 3_600_000;
/** The most people enrolled within any 24 hours. */
function busiestDay(people: readonly EnrolledPerson[]): EnrolledPerson[] {
  const inOrder = [...people].sort((a, b) => a.enrolledAt.getTime() - b.enrolledAt.getTime());
  let best: EnrolledPerson[] = [];
  let from = 0;
  for (const [to, last] of inOrder.entries()) {
    while ((inOrder[from]?.enrolledAt.getTime() ?? 0) <= last.enrolledAt.getTime() - DAY_MS) from++;
    if (to - from + 1 > best.length) best = inOrder.slice(from, to + 1);
  }
  return best;
}

/** What an officer's enrollments of the last weeks say about them. */
export function officerSignals(people: readonly EnrolledPerson[]): Signal[] {
  const signals: Signal[] = [];
  const add = (name: string, score: number, who: Iterable<string>) =>
    signals.push({ name, score, people: [...new Set(who)].sort() });

  const day = busiestDay(people);
  // It says nothing about any one of them.
  if (day.length > LIMITS.enrollmentsInDay) add("many_enrollments", 40, []);

  const atOnePoint = people
    .map(({ id, samePoint }) => [id, ...samePoint])
    .filter((group) => group.length >= LIMITS.atOnePoint);
  if (atOnePoint.length > 0) add("same_point", 60, atOnePoint.flat());

  // When it was done, not when it reached us: that can be days later.
  const late = people.filter(({ enrolledAt, recordedAt, country }) =>
    atOddHour(recordedAt ?? enrolledAt, country),
  );
  if (late.length >= LIMITS.oddHours) add("odd_hours", 30, []);

  // One photo for two families: one of them is not who they are said to be.
  const photographed = people.filter(({ samePhoto }) => samePhoto.length > 0);
  if (photographed.length > 0) {
    add(
      "same_photo",
      60,
      photographed.flatMap(({ id, samePhoto }) => [id, ...samePhoto]),
    );
  }

  const sharing = people.filter(({ sharedWith }) => sharedWith.length > 0);
  if (sharing.length >= LIMITS.sharedNumbers) {
    add(
      "shared_numbers",
      40,
      sharing.flatMap(({ id, sharedWith }) => [id, ...sharedWith]),
    );
  }

  const withNumber = people.filter(({ agentId }) => agentId !== null);
  const byAgent = Map.groupBy(withNumber, ({ agentId }) => agentId);
  const most = Math.max(0, ...[...byAgent.values()].map((of) => of.length));
  if (most >= LIMITS.withOneAgent && most >= LIMITS.oneAgentShare * withNumber.length) {
    add("one_agent", 30, []);
  }
  return signals;
}

export interface PayeeSignals {
  outsideArea: boolean;
  nameScore: number | null;
  simSwappedAt: Date | null;
  sharesNumber: boolean;
}
export const LOW_NAME_SCORE = 85;
export const SIM_SWAP_DAYS = 7;

/** What is known about somebody who is to be paid. */
export function payeeSignals(id: string, facts: PayeeSignals, now: Date): Signal[] {
  const { outsideArea, nameScore, simSwappedAt, sharesNumber } = facts;
  const swapped =
    simSwappedAt !== null && now.getTime() - simSwappedAt.getTime() < SIM_SWAP_DAYS * DAY_MS;
  return [
    // Whoever has their number now may not be them: this one is enough.
    ...(swapped ? [{ name: "sim_swapped", score: 60 }] : []),
    ...(nameScore !== null && nameScore < LOW_NAME_SCORE
      ? [{ name: "low_name_score", score: 30 }]
      : []),
    ...(outsideArea ? [{ name: "outside_area", score: 20 }] : []),
    ...(sharesNumber ? [{ name: "shared_number", score: 30 }] : []),
  ].map((signal) => ({ ...signal, people: [id] }));
}
