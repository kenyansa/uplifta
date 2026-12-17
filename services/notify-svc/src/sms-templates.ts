// What our text messages say. Plain words, and only letters that every phone
// shows and that fit 160 to a message: no accents, no curly quotes.
import { format, type Money } from "@uplifta/money";

export interface PaidFacts {
  amount: Money;
  transferId: string;
  helpNumber: string;
}

const PAID: Record<"en" | "sw", (amount: string, ref: string, help: string) => string> = {
  en: (amount, ref, help) =>
    `Uplifta: you have received ${amount}. It is yours, with nothing to pay back. ` +
    `Never share your PIN. Any problem? Call free ${help}. Ref ${ref}`,
  sw: (amount, ref, help) =>
    `Uplifta: umepokea ${amount}. Ni zako, hutalipa chochote. ` +
    `Usimpe mtu PIN yako. Una tatizo? Piga bure ${help}. Kumb ${ref}`,
};

/** In Swahili or, for every other language so far, in English. */
export function paidSms(language: string, { amount, transferId, helpNumber }: PaidFacts): string {
  const shown = format(amount)
    // Nobody is paid cents, and a special space would make the message longer.
    .replace(/\.00$/, "")
    .replace(/\s/g, " ");
  // The end of a version 7 id is its random part.
  const ref = transferId.slice(-6).toUpperCase();
  return PAID[language === "sw" ? "sw" : "en"](shown, ref, helpNumber);
}
