// What our text messages say. Plain words, and only letters that every phone
// shows and that fit 160 to a message: no accents, no curly quotes.
import { format, type Money } from "@uplifta/money";

export interface PaidFacts {
  amount: Money;
  transferId: string;
  /** The USSD code where they report a problem, and see their payments (§8 EGR-6). */
  ussdCode: string;
}

const PAID: Record<"en" | "sw", (amount: string, ref: string, code: string) => string> = {
  en: (amount, ref, code) =>
    `Uplifta: you have received ${amount}. It is yours, with nothing to pay back. ` +
    `Never share your PIN. Any problem? Dial ${code} free. Ref ${ref}`,
  sw: (amount, ref, code) =>
    `Uplifta: umepokea ${amount}. Ni zako, hutalipa chochote. ` +
    `Usimpe mtu PIN yako. Una tatizo? Piga ${code} bure. Kumb ${ref}`,
};

/** In Swahili or, for every other language so far, in English. */
export function paidSms(language: string, { amount, transferId, ussdCode }: PaidFacts): string {
  const shown = format(amount)
    // Nobody is paid cents, and a special space would make the message longer.
    .replace(/\.00$/, "")
    .replace(/\s/g, " ");
  // The end of a version 7 id is its random part.
  const ref = transferId.slice(-6).toUpperCase();
  return PAID[language === "sw" ? "sw" : "en"](shown, ref, ussdCode);
}
