// Every word the website says, in one place, so that it can be translated
// (§11.4). Swahili is next; it needs a translator, not a machine.
import type { Country, Donation, MonthlyGift } from "./api.ts";

export const LOCALE = "en-GB";

export const COUNTRY_NAMES: Record<Country, string> = {
  KE: "Kenya",
  UG: "Uganda",
  TZ: "Tanzania",
  MW: "Malawi",
  BW: "Botswana",
};

export const text = {
  demo: "This is a demonstration. No real money moves, and no real families are shown.",
  skip: "Skip to the content",
  nav: {
    label: "Main",
    give: "Give",
    giving: "Your giving",
    impact: "Our impact",
    signIn: "Sign in",
    signOut: "Sign out",
  },
  loading: "One moment…",
  tryAgain: "Try again",
  errors: {
    offline: "We could not reach Uplifta. Check your connection and try again.",
    busy: "Too many tries at once. Wait a minute and try again.",
    provider: "The payment service is not answering. You have not been charged. Try again soon.",
    email: "We could not send the email. Try again in a few minutes.",
    later:
      "We cannot check a gift of this size right now. You have not been charged. Try again soon.",
    signedOut: "You have been signed out. Sign in again to go on.",
    other: "Something went wrong on our side. Try again in a moment.",
    notFound: "We could not find this gift. If it is yours, sign in to see it.",
  },
  impact: {
    title: "Our impact",
    lead: "Where gifts have gone, as our books record it. Families are never named, and small groups are not shown on their own.",
    raised: "Put into programmes",
    delivered: "Delivered to families",
    families: "Families reached",
    countries: "Countries",
    days: "From approval to cash",
    fraud: "Lost to fraud",
    hidden: (smallest: number) => `Fewer than ${String(smallest)}`,
    hiddenNote: (smallest: number) =>
      `Where fewer than ${String(smallest)} families were paid, or a figure would let such a group be worked out, it is not shown, to keep them from being recognised.`,
    byCountry: "By country",
    country: "Country",
    updated: (at: string | null) =>
      at === null ? "No figures yet." : `Figures up to ${dayAndTime(at)}.`,
    dayCount: (n: number) => `${n.toLocaleString(LOCALE)} day${n === 1 ? "" : "s"}`,
    percent: (r: number) => `${(Math.round(r * 1000) / 10).toLocaleString(LOCALE)}%`,
    none: "–",
    empty: "No families have been paid yet.",
  },
  went: {
    title: "Where it went",
    lead: "Programmes your gift went into, and how much of each programme's money has reached families.",
    notYet: "Your gift has not been put into a programme yet. It will be soon.",
    programme: (country: string) => `${country} programme`,
    share: (part: string, dollars: string) => `${part} (${dollars})`,
    paidOut: "of this programme's money is with families",
    rest: "The rest is waiting to be put into a programme.",
  },
  home: {
    title: "Give cash. Families decide.",
    lead: "Your gift goes as cash to verified families in five countries. They know best what they need: school fees, a roof, seeds, medicine.",
    quickTitle: "Make a gift",
    quickButton: "Continue",
    howTitle: "How your gift travels",
    how: [
      {
        title: "You give in your own currency",
        body: "By card, or with M-Pesa in Kenya. Your receipt has a number you can always come back to.",
      },
      {
        title: "We put it in a programme",
        body: "The exchange rate is fixed and written down at that moment. You choose a country, or leave it to us.",
      },
      {
        title: "Families are checked by two people",
        body: "Whoever enrols a family can never be the one who verifies it.",
      },
      {
        title: "Cash arrives on their phone",
        body: "As mobile money or to a bank account. It is theirs, with no conditions on how to use it.",
      },
    ],
    whyTitle: "Built so that you can check",
    why: [
      {
        title: "Every movement is written down",
        body: "Our books only ever grow. A mistake is corrected with a new entry, never by changing an old one.",
      },
      {
        title: "Nobody can pay alone",
        body: "One person prepares a payment and another approves it. Large ones need two approvals.",
      },
      {
        title: "You can change your mind",
        body: "Soon after giving by card, you can take your gift back yourself. Later, ask us and a person looks at it.",
      },
    ],
    whereTitle: "Where your gift can go",
    whereBody: "Choose one country, or let us send it where it is needed most.",
    giveTo: (name: string) => `Give to ${name}`,
  },
  give: {
    title: "Make a gift",
    how: "How often",
    once: "Once",
    monthly: "Every month",
    currency: "Currency",
    amount: "Amount",
    otherAmount: (currency: string) => `Amount in ${currency}`,
    range: (min: string, max: string) => `Between ${min} and ${max}.`,
    whole: "Use a whole number, without cents.",
    decimals: "Enter an amount such as 25 or 25.50.",
    where: "Where it helps",
    anywhere: "Where it is needed most",
    email: "Email for your receipt",
    emailHint: "Optional. We use it for receipts only.",
    name: "Your full name",
    nameHint:
      "We look up the names of people who give large amounts in a sanctions list. We do not keep it.",
    nameMissing: "Enter your full name, as on your passport or ID card.",
    emailWrong: "Enter an address such as name@example.org.",
    monthlyCard: "Monthly gifts need a card. Choose another currency to give every month.",
    monthlySignIn: "Sign in to give every month, so that you can stop it at any time.",
    signInFirst: "Sign in and continue",
    next: "Continue to payment",
  },
  pay: {
    title: "Pay for your gift",
    summary: "Your gift",
    cardTitle: "Card details",
    cardSafe: "You type these into PayPal's own fields. Uplifta never sees your card number.",
    cardTest: "In this demonstration only PayPal's test cards work.",
    name: "Name on the card",
    number: "Card number",
    expiry: "Expiry date",
    cvv: "Security code",
    loadingFields: "Loading the card fields…",
    noFields:
      "The card fields could not be loaded. A blocker in your browser may have stopped them.",
    incomplete: "Check the card details: something is missing or not right.",
    refusedFields: "PayPal could not take these card details. Check them and try again.",
    give: (amount: string) => `Give ${amount}`,
    monthlyNote: "We charge this card on the same day each month, until you stop it.",
    canceled: "You closed your bank's page, so you have not been charged. You can try again.",
    phone: "Your M-Pesa number",
    phoneTest: "In this demonstration only Safaricom's test number works: 254708374149.",
    phoneHint:
      "Such as 0712 345 678. We ask M-Pesa to send a request to this phone, and do not keep it.",
    phoneWrong: "Enter a Kenyan mobile number such as 0712 345 678.",
    ask: "Send the request to my phone",
    waiting: "We are waiting for your payment to be confirmed",
    waitingCard: "This takes a few seconds. You can stay on this page.",
    waitingPhone: "Enter your M-Pesa PIN on your phone to finish.",
    slow: "This is taking longer than usual. You can close this page: if you gave an email address, your receipt comes there once the payment is confirmed. Do not pay again.",
    failed: "The payment did not go through",
    failedBody: "You have not been charged.",
    again: "Start again",
    change: "Change this gift",
  },
  thanks: {
    title: "Thank you",
    lead: (where: string) => `Your gift will go as cash to families ${where}.`,
    receiptTitle: "Your receipt",
    sent: "We are sending it to your email as well.",
    keep: "Keep the receipt number. It is how we find your gift.",
    print: "Print the receipt",
    see: "See your giving",
    more: "Give again",
  },
  receipt: {
    number: "Receipt number",
    amount: "Amount",
    date: "Date",
    where: "Where it helps",
    paidWith: "Paid with",
    howOften: "How often",
    mpesaNumber: "M-Pesa receipt",
    state: "Status",
  },
  signIn: {
    title: "Sign in",
    lead: "We email you a link. There is no password to remember, and a first visit makes your account.",
    email: "Your email address",
    send: "Email me a link",
    sentTitle: "Look in your inbox",
    sentBody: (email: string) =>
      `If it does not arrive at ${email} in a few minutes, check the spam folder. The link works once, for 15 minutes.`,
    other: "Use another address",
    confirmTitle: "Finish signing in",
    confirmBody: "This link signs you in on this device.",
    confirm: "Sign me in",
    expired: "This link was used already, or is older than 15 minutes. Ask for a new one.",
  },
  giving: {
    title: "Your giving",
    signedInAs: (email: string) => `Signed in as ${email}`,
    monthlyTitle: "Monthly gifts",
    historyTitle: "Gifts you have made",
    none: "No gifts here yet",
    noneBody: "Gifts you make while signed in are listed here. Gifts made as a guest are not.",
    each: "every month",
    next: (date: string) => `Next on ${date}`,
    charging: "A payment is under way",
    stop: "Stop this gift",
    stopAsk: "Stop this monthly gift? Nothing more will be charged.",
    stopYes: "Yes, stop it",
    keep: "Keep it",
    open: "See this gift",
  },
  gift: {
    title: "Your gift",
    back: "All your giving",
    refundTitle: "Changed your mind?",
    refundNow: "Families have not received this gift yet, so you can still take it back.",
    refundUntil: (date: string) =>
      `You can do this yourself until ${date}. After that we look at it first.`,
    refundButton: "Take this gift back",
    refundAsk: (amount: string) => `Return ${amount} to the card you paid with?`,
    refundYes: "Yes, return it",
    refundNo: "Leave it with families",
    disbursed:
      "This gift is already on its way to families, so it cannot simply be returned. You can ask us to look at it, or let your gift stay and tell us where you would like us to help next.",
    windowPassed:
      "The time to take this gift back yourself has passed. You can ask us to look at it.",
    method: "This gift cannot be returned automatically. You can ask us to look at it.",
    ask: "Ask for a refund",
    elsewhere: "Or help another country instead",
    elsewhereButton: "Tell us your wish",
    pending: "We have your request. Someone from our finance team will look at it.",
    pendingElsewhere: (name: string) =>
      `We have your request to help in ${name}. Someone from our finance team will look at it.`,
    declined: (reason: string) => `We could not return this gift. ${reason}`,
    refunding: "Your gift is being returned. Banks often take a few days to show it.",
  },
  notFound: {
    title: "This page does not exist",
    body: "The address may be mistyped, or the page has moved.",
    home: "Go to the start",
  },
  footer: { values: "Human centred · Transparent · Collaborative · Impact focused" },
};

export const STATUS: Record<
  Donation["status"],
  { label: string; tone: "neutral" | "progress" | "success" | "attention" | "danger" }
> = {
  created: { label: "Not paid", tone: "neutral" },
  requires_action: { label: "Not paid", tone: "neutral" },
  processing: { label: "Being confirmed", tone: "progress" },
  succeeded: { label: "Received", tone: "success" },
  failed: { label: "Did not go through", tone: "danger" },
  canceled: { label: "Cancelled", tone: "neutral" },
  refund_pending: { label: "Being returned", tone: "progress" },
  refunded: { label: "Returned to you", tone: "neutral" },
  disputed: { label: "Questioned with your bank", tone: "attention" },
};

export const MONTHLY_STATUS: Record<
  MonthlyGift["status"],
  { label: string; tone: "neutral" | "success" | "attention" }
> = {
  active: { label: "Active", tone: "success" },
  lapsed: { label: "Ended: the card was declined", tone: "attention" },
  canceled: { label: "Stopped", tone: "neutral" },
};

/** Why a payment did not work, where the donor can do something about it. */
export function whyItFailed(code: string | null): string {
  switch (code) {
    case null:
      return "You have not been charged.";
    case "wrong_pin":
      return "The M-Pesa PIN was not right. You have not been charged.";
    case "canceled_by_donor":
      return "The request on your phone was cancelled. You have not been charged.";
    case "insufficient_funds":
      return "There was not enough money in the account. You have not been charged.";
    case "phone_unreachable":
    case "expired":
      return "There was no answer on the phone. You have not been charged.";
    case "test_phone_only":
      return text.pay.phoneTest;
    case "not_accepted":
      return "We could not accept this gift. You have not been charged. If you tried several times, wait a day and try again.";
    case "try_later":
      return text.errors.later;
    case "prompt_not_sent":
    case "provider_unavailable":
      return "M-Pesa could not send the request. You have not been charged. Try again.";
    default:
      return "Your bank or M-Pesa said no. You have not been charged. Another card may work.";
  }
}

export const inCountry = (country: Country | null) =>
  country === null ? "where it is needed most" : `in ${COUNTRY_NAMES[country]}`;

export const day = (iso: string) =>
  new Intl.DateTimeFormat(LOCALE, { dateStyle: "long" }).format(new Date(iso));
export const dayAndTime = (iso: string) =>
  new Intl.DateTimeFormat(LOCALE, { dateStyle: "long", timeStyle: "short" }).format(new Date(iso));
