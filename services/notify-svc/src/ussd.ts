// The beneficiary's menu on a feature phone (§2, §9.2 KYB-7): their status,
// their last payment, and a grievance. Africa's Talking sends what was typed
// so far, each choice after a `*`; we answer CON to go on, END to finish.
// Plain letters only, and at most 182 characters to a screen.
import { format, type Money } from "@uplifta/money";
import type { grievanceKind } from "@uplifta/contracts";
import type { z } from "zod";

export type Kind = z.infer<typeof grievanceKind>;
export type Language = "en" | "sw";
/** Swahili, or English for every other language so far, as in our text messages. */
export const languageOf = (language: string | undefined): Language =>
  language === "sw" ? "sw" : "en";

/** The order on the menu. */
export const KINDS: readonly Kind[] = [
  "not_received",
  "wrong_person",
  "money_taken",
  "staff_misconduct",
  "other",
];
export const SCREEN_MAX = 182;
const WORDS_MAX = 480;

interface Texts {
  menu: string;
  kinds: string;
  words: string;
  unknown: string;
  noPayment: string;
  lastPayment: (amount: string, day: string) => string;
  status: Record<StatusGroup, (help: string) => string>;
  filed: (number: string, holding: boolean, secret: boolean) => string;
  notOurs: string;
  notAChoice: string;
  later: string;
}
type StatusGroup = "paid" | "checking" | "paused" | "done" | "out";
const GROUPS: Record<string, StatusGroup> = {
  approved: "paid",
  active: "paid",
  censused: "checking",
  enrolled: "checking",
  verified: "checking",
  eligible: "checking",
  on_hold: "paused",
  flagged: "paused",
  graduated: "done",
  rejected: "out",
  withdrawn: "out",
};

export const TEXTS: Record<Language, Texts> = {
  en: {
    menu: "Uplifta\n1. My status\n2. My last payment\n3. Report a problem",
    kinds:
      "What is the problem?\n1. Money did not come\n2. Paid to someone else\n" +
      "3. Someone took my money\n4. A staff member or agent\n5. Something else",
    words: "Tell us in a few words, or send 0 to skip.",
    unknown: "We do not know this number. You can still report a problem: dial again and choose 3.",
    noPayment: "You have no payment yet.",
    lastPayment: (amount, day) => `Your last payment: ${amount} on ${day}.`,
    status: {
      paid: () => "You are in the programme. Your next payment comes with the next round.",
      checking: () => "We are still checking your registration. We will tell you by SMS.",
      paused: (help) =>
        `Your payments are paused while we check something. To ask why, call free ${help}.`,
      done: () => "You have completed the programme. Thank you.",
      out: (help) => `You are not in the programme now. To ask why, call free ${help}.`,
    },
    filed: (number, holding, secret) =>
      `Thank you. Your number is ${number}. Keep it.` +
      (holding ? " Your payments are paused until we look into it." : "") +
      (secret ? " Only our integrity team sees this." : ""),
    notOurs: "Sorry, Uplifta has no programme where this number is from.",
    notAChoice: "That is not a choice. Please dial again.",
    later: "Sorry, we cannot answer now. Please try again later.",
  },
  sw: {
    menu: "Uplifta\n1. Hali yangu\n2. Malipo yangu ya mwisho\n3. Ripoti tatizo",
    kinds:
      "Tatizo ni nini?\n1. Pesa hazikufika\n2. Zimelipwa kwa mtu mwingine\n" +
      "3. Mtu amechukua pesa zangu\n4. Mfanyakazi au wakala\n5. Jambo lingine",
    words: "Tueleze kwa maneno machache, au tuma 0 kuruka.",
    unknown: "Hatuijui namba hii. Bado unaweza kuripoti tatizo: piga tena uchague 3.",
    noPayment: "Bado hujapata malipo.",
    lastPayment: (amount, day) => `Malipo yako ya mwisho: ${amount} tarehe ${day}.`,
    status: {
      paid: () => "Uko kwenye mpango. Malipo yako yajayo yatakuja na awamu ijayo.",
      checking: () => "Bado tunakagua usajili wako. Tutakujulisha kwa SMS.",
      paused: (help) => `Malipo yako yamesimamishwa tunapokagua jambo. Kuuliza, piga bure ${help}.`,
      done: () => "Umemaliza mpango. Asante.",
      out: (help) => `Haupo kwenye mpango sasa. Kuuliza kwa nini, piga bure ${help}.`,
    },
    filed: (number, holding, secret) =>
      `Asante. Namba yako ni ${number}. Itunze.` +
      (holding ? " Malipo yako yamesimamishwa hadi tuchunguze." : "") +
      (secret ? " Timu yetu ya uadilifu pekee itaona hili." : ""),
    notOurs: "Samahani, Uplifta haina mpango mahali namba hii inatoka.",
    notAChoice: "Hilo si chaguo. Tafadhali piga tena.",
    later: "Samahani, hatuwezi kujibu sasa. Tafadhali jaribu baadaye.",
  },
};

export interface Facts {
  language: Language;
  /** Null when the number is nobody's we know. */
  status: string | null;
  lastPayment: { amount: Money; at: Date } | null;
  help: string;
}

export type Step =
  | { say: string; end: boolean }
  /** Done with the menu: file this, then say `filed`. */
  | { file: { kind: Kind; words: string | null } };

const con = (say: string): Step => ({ say: `CON ${say}`, end: false });
const end = (say: string): Step => ({ say: `END ${say}`, end: true });

/** Somebody's own words, as plain as they came: no control characters, at most 480. */
export function cleanWords(typed: string): string | null {
  const words = typed
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, WORDS_MAX)
    .trim();
  return words === "" || words === "0" ? null : words;
}

const money = (amount: Money) => format(amount).replace(/\.00$/, "").replace(/\s/g, " ");
const day = (at: Date) =>
  `${String(at.getUTCDate()).padStart(2, "0")}/${String(at.getUTCMonth() + 1).padStart(2, "0")}/${String(at.getUTCFullYear())}`;

/** What to answer to what was typed so far. */
export function ussd(text: string, facts: Facts): Step {
  const t = TEXTS[facts.language];
  if (text === "") return con(t.menu);
  const [first, second, ...rest] = text.split("*");
  if (first === "1" && second === undefined) {
    if (facts.status === null) return end(t.unknown);
    const group = GROUPS[facts.status] ?? "checking";
    return end(t.status[group](facts.help));
  }
  if (first === "2" && second === undefined) {
    if (facts.status === null) return end(t.unknown);
    const last = facts.lastPayment;
    return end(last === null ? t.noPayment : t.lastPayment(money(last.amount), day(last.at)));
  }
  if (first !== "3") return end(t.notAChoice);
  if (second === undefined) return con(t.kinds);
  const kind = KINDS[Number(second) - 1];
  if (!/^[1-5]$/.test(second) || kind === undefined) return end(t.notAChoice);
  // Their words may hold a * of their own.
  if (rest.length === 0) return con(t.words);
  return { file: { kind, words: cleanWords(rest.join("*")) } };
}

/** What a text message to us is about: it may start with the menu's number. */
export function smsGrievance(text: string): { kind: Kind; words: string | null } {
  const match = /^\s*([1-5])(?:[\s.):-]+|$)([\s\S]*)$/.exec(text);
  const kind = match === null ? undefined : KINDS[Number(match[1]) - 1];
  if (match === null || kind === undefined) return { kind: "other", words: cleanWords(text) };
  return { kind, words: cleanWords(match[2] ?? "") };
}

/** The answer by SMS to a grievance sent by SMS. */
export function smsFiled(language: Language, number: string, holding: boolean, kind: Kind) {
  return `Uplifta: ${TEXTS[language].filed(number, holding, kind === "staff_misconduct")}`;
}
