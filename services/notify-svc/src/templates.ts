// What our emails say. Plain words, the amount with its currency code, and no
// more about the donor than they need to recognise the gift.
import { format, type Money } from "@uplifta/money";

export interface Email {
  subject: string;
  text: string;
  html: string;
}

// Brand colours (§11.2). Mail programs know no stylesheets or variables.
const FOREST = "#123C35";
const LIME = "#D7F36A";
const IVORY = "#F5F6F0";

/** Between a currency and its amount. In plain text it only gets in the way of searching. */
const NO_BREAK = "\u00a0";

const escape = (text: string) =>
  text.replace(/[&<>"']/g, (character) => `&#${String(character.charCodeAt(0))};`);

interface Content {
  subject: string;
  title: string;
  paragraphs: string[];
  facts?: [string, string][];
  action?: { label: string; href: string };
  footer: string;
}

function email({ subject, title, paragraphs, facts = [], action, footer }: Content): Email {
  const text = [
    title,
    ...paragraphs,
    ...(facts.length === 0 ? [] : [facts.map(([name, value]) => `${name}: ${value}`).join("\n")]),
    ...(action === undefined ? [] : [`${action.label}:\n${action.href}`]),
    `--\n${footer}`,
  ]
    .join("\n\n")
    .replaceAll(NO_BREAK, " ");
  const p = (content: string) =>
    `<p style="margin:0 0 16px;font-size:16px;line-height:1.5">${content}</p>`;
  const rows = facts
    .map(
      ([name, value]) =>
        `<tr><th scope="row" style="padding:8px 16px 8px 0;text-align:left;font-weight:400">${escape(name)}</th>` +
        `<td style="padding:8px 0;font-weight:700">${escape(value)}</td></tr>`,
    )
    .join("");
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escape(subject)}</title></head>` +
    `<body style="margin:0;background:${IVORY};color:${FOREST};font-family:'Plus Jakarta Sans',Arial,sans-serif">` +
    `<div style="max-width:560px;margin:0 auto;padding:32px 20px">` +
    `<p style="margin:0 0 24px;font-size:20px;font-weight:800">Uplifta</p>` +
    `<h1 style="margin:0 0 16px;font-size:24px">${escape(title)}</h1>` +
    paragraphs.map((paragraph) => p(escape(paragraph))).join("") +
    (rows === "" ? "" : `<table style="margin:0 0 24px;font-size:16px">${rows}</table>`) +
    (action === undefined
      ? ""
      : `<p style="margin:0 0 24px"><a href="${escape(action.href)}" style="display:inline-block;` +
        `padding:12px 24px;border-radius:24px;background:${LIME};color:${FOREST};font-weight:700">` +
        `${escape(action.label)}</a></p>`) +
    `<p style="margin:0;font-size:14px;line-height:1.5">${escape(footer)}</p></div></body></html>`;
  return { subject: subject.replaceAll(NO_BREAK, " "), text, html };
}

const DEMO = "Uplifta is a demonstration. No real money was moved.";

export const COUNTRIES: Record<string, string> = {
  KE: "Kenya",
  UG: "Uganda",
  TZ: "Tanzania",
  MW: "Malawi",
  BW: "Botswana",
};

export interface Gift {
  amount: Money;
  receiptNumber: string;
  succeededAt: Date;
  monthly: boolean;
  /** A country's code, or null: wherever it is needed most. */
  country: string | null;
  paidWith: string;
}

const day = (date: Date) =>
  new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "UTC" }).format(date);

export function receiptEmail(gift: Gift, siteUrl: string): Email {
  const where = gift.country === null ? undefined : COUNTRIES[gift.country];
  return email({
    subject: `Your receipt for ${format(gift.amount)} (${gift.receiptNumber})`,
    title: "Thank you for your gift",
    paragraphs: [
      `Your gift goes to families ${where === undefined ? "where it is needed most" : `in ${where}`}, as cash that they decide how to use.`,
    ],
    facts: [
      ["Amount", format(gift.amount)],
      ["Receipt number", gift.receiptNumber],
      ["Date", day(gift.succeededAt)],
      ["Paid with", gift.paidWith],
      ["How often", gift.monthly ? "Every month" : "Once"],
    ],
    action: { label: "See your giving", href: new URL("/giving", siteUrl).href },
    footer: gift.monthly ? `You can stop your monthly gift there at any time. ${DEMO}` : DEMO,
  });
}

export function refundEmail(refunded: Money, gift: Gift): Email {
  return email({
    subject: `We have refunded ${format(refunded)} (${gift.receiptNumber})`,
    title: "Your refund is on its way",
    paragraphs: [
      `It goes back to ${gift.paidWith}. Banks often take a few days to show it.`,
      "Thank you for having given.",
    ],
    facts: [
      ["Refunded", format(refunded)],
      ["Your gift", format(gift.amount)],
      ["Receipt number", gift.receiptNumber],
    ],
    footer: DEMO,
  });
}

export function signInEmail(link: string): Email {
  return email({
    subject: "Your link to sign in to Uplifta",
    title: "Sign in to Uplifta",
    paragraphs: ["This link works once, for 15 minutes."],
    action: { label: "Sign in", href: link },
    footer:
      "Did you not ask for this? Then you can ignore it: nobody can sign in without this link. Never pass it on.",
  });
}
