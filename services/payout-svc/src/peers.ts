// What this service asks of the registry, the ledger and risk-svc.
import { RAILS, moneyWire, payoutCountry, type PayoutCountry, type Rail } from "@uplifta/contracts";
import { fxRate, toMinorString, type CurrencyCode, type FxRate, type Money } from "@uplifta/money";
import { z } from "zod";
import { ask, type Peer } from "./http.ts";

export interface Cycle {
  id: string;
  programmeId: string;
  country: PayoutCountry;
  /** What each beneficiary gets. */
  amount: Money;
  payOn: string;
}
export interface Payee {
  beneficiaryId: string;
  language: string;
  instrumentId: string;
  rail: Rail;
  numberToken: string;
  bankCode: string | null;
  numberChangedAt: Date | null;
}
export interface Registry {
  /** Throws Refusal `cycle_not_found`. */
  cycle(id: string): Promise<Cycle>;
  /** One page of whom the cycle pays now, by beneficiary id. */
  payees(cycleId: string, after: string | null): Promise<{ payees: Payee[]; next: string | null }>;
  /** One person, if they are still to be paid; null if not. */
  payee(cycleId: string, beneficiaryId: string): Promise<Payee | null>;
}

export interface Vault {
  /** The number behind a token. Audited there, with what it is for. Never store or log it. */
  open(token: string, reason: string): Promise<string>;
}

export interface Ledger {
  latestRate(from: CurrencyCode, to: CurrencyCode): Promise<FxRate>;
  /** Safe to repeat. Throws Refusal for a definite no, and anything else when it is not sure. */
  reserve(reservation: { id: string; programmeId: string; amount: Money }): Promise<void>;
  /** Books a payment that arrived. Safe to repeat, and refuses as `reserve` does. */
  settle(paid: {
    attemptId: string;
    programmeId: string;
    reserved: Money;
    rail: Rail;
    amount: Money;
    fxRateId: string;
  }): Promise<void>;
  /** `settle` for many payments of one programme and rail. Refused, none of them is booked. */
  settleMany(paid: {
    programmeId: string;
    rail: Rail;
    fxRateId: string;
    payments: readonly { attemptId: string; reserved: Money; amount: Money }[];
  }): Promise<void>;
  /** Gives back to the fund what nobody was paid. The same goes for it. */
  release(unpaid: { attemptId: string; programmeId: string; amount: Money }): Promise<void>;
}

export interface PayoutQuestion {
  screeningId: string;
  batchId: string;
  programmeId: string;
  amount: Money;
  payees: readonly { transferId: string; beneficiaryId: string; numberChangedAt: Date | null }[];
}
export interface Risk {
  /** Whom not to pay, and why. Safe to repeat. No answer throws, and means nobody is cleared. */
  screen(question: PayoutQuestion): Promise<{ transferId: string; rules: string[] }[]>;
}

const wire = (amount: Money) => ({
  amount_minor: toMinorString(amount),
  currency: amount.currency,
});

const rail = z.enum(Object.keys(RAILS) as [Rail, ...Rail[]]);
const cycleAnswer = z.object({
  cycle_id: z.string(),
  programme_id: z.string(),
  country: payoutCountry,
  amount: moneyWire,
  pay_on: z.string(),
});
const payeeAnswer = z.object({
  beneficiary_id: z.string(),
  language: z.string(),
  instrument_id: z.string(),
  rail,
  number_token: z.string(),
  bank_code: z.string().nullable(),
  number_changed_at: z.string().nullable(),
});
const payeesAnswer = z.object({ payees: z.array(payeeAnswer), next: z.string().nullable() });
const toPayee = (payee: z.output<typeof payeeAnswer>): Payee => ({
  beneficiaryId: payee.beneficiary_id,
  language: payee.language,
  instrumentId: payee.instrument_id,
  rail: payee.rail,
  numberToken: payee.number_token,
  bankCode: payee.bank_code,
  numberChangedAt: payee.number_changed_at === null ? null : new Date(payee.number_changed_at),
});

export function httpRegistry(peer: Peer): Registry {
  return {
    async cycle(id) {
      const found = await ask("registry-svc", peer, {
        path: `/cycles/${id}`,
        answer: cycleAnswer,
        refusals: ["cycle_not_found"],
      });
      return {
        id: found.cycle_id,
        programmeId: found.programme_id,
        country: found.country,
        amount: found.amount,
        payOn: found.pay_on,
      };
    },
    async payees(cycleId, after) {
      const query = after === null ? "" : `?after=${after}`;
      const page = await ask("registry-svc", peer, {
        path: `/cycles/${cycleId}/payees${query}`,
        answer: payeesAnswer,
      });
      return {
        payees: page.payees.map(toPayee),
        next: page.next,
      };
    },
    async payee(cycleId, beneficiaryId) {
      const { payee } = await ask("registry-svc", peer, {
        path: `/cycles/${cycleId}/payees/${beneficiaryId}`,
        answer: z.object({ payee: payeeAnswer.nullable() }),
      });
      if (payee !== null && payee.beneficiary_id !== beneficiaryId) {
        throw new Error("the registry answered about somebody else");
      }
      return payee && toPayee(payee);
    },
  };
}

export function httpVault(peer: Peer): Vault {
  return {
    async open(token, reason) {
      const { value } = await ask("vault-svc", peer, {
        path: `/tokens/${token}/detokenise`,
        body: { reason },
        answer: z.object({ value: z.string().min(1) }),
        refusals: ["not_found"],
      });
      return value;
    },
  };
}

const rateAnswer = z.object({
  rate_id: z.string(),
  from: z.string(),
  to: z.string(),
  numerator: z.string(),
  denominator: z.string(),
});

const CANNOT_BE_BOOKED = [
  "insufficient_funds",
  "unknown_account",
  "unknown_fx_rate",
  "invalid_conversion",
  "reserved_amount_mismatch",
  "posting_conflict",
];

export function httpLedger(peer: Peer): Ledger {
  return {
    async latestRate(from, to) {
      const found = await ask("ledger-svc", peer, {
        path: `/fx-rates/latest?from=${from}&to=${to}`,
        answer: rateAnswer,
      });
      if (found.from !== from || found.to !== to) throw new Error("the ledger gave another rate");
      return fxRate({
        id: found.rate_id,
        from,
        to,
        numerator: BigInt(found.numerator),
        denominator: BigInt(found.denominator),
      });
    },
    async reserve({ id, programmeId, amount }) {
      await ask("ledger-svc", peer, {
        path: "/funds/reserve",
        body: { reservation_id: id, programme_id: programmeId, amount: wire(amount) },
        answer: z.object({ entry_id: z.string() }),
        refusals: ["insufficient_funds", "unknown_account"],
      });
    },
    async settle({ attemptId, programmeId, reserved, rail, amount, fxRateId }) {
      await ask("ledger-svc", peer, {
        path: "/funds/settle",
        body: {
          attempt_id: attemptId,
          programme_id: programmeId,
          reserved: wire(reserved),
          rail,
          paid: wire(amount),
          fx_rate_id: fxRateId,
        },
        answer: z.object({ entry_id: z.string() }),
        refusals: CANNOT_BE_BOOKED,
      });
    },
    async settleMany({ programmeId, rail, fxRateId, payments }) {
      const { entries } = await ask("ledger-svc", peer, {
        path: "/funds/settle-many",
        body: {
          programme_id: programmeId,
          rail,
          fx_rate_id: fxRateId,
          payments: payments.map(({ attemptId, reserved, amount }) => ({
            attempt_id: attemptId,
            reserved: wire(reserved),
            paid: wire(amount),
          })),
        },
        answer: z.object({ entries: z.array(z.object({ attempt_id: z.string() })) }),
        refusals: CANNOT_BE_BOOKED,
      });
      const booked = new Set(entries.map((entry) => entry.attempt_id));
      if (!payments.every(({ attemptId }) => booked.has(attemptId))) {
        throw new Error("the ledger did not say that it booked every payment");
      }
    },
    async release({ attemptId, programmeId, amount }) {
      await ask("ledger-svc", peer, {
        path: "/funds/release",
        body: { attempt_id: attemptId, programme_id: programmeId, amount: wire(amount) },
        answer: z.object({ entry_id: z.string() }),
        refusals: CANNOT_BE_BOOKED,
      });
    },
  };
}

export function httpRisk(peer: Peer): Risk {
  return {
    async screen({ screeningId, batchId, programmeId, amount, payees }) {
      const { held } = await ask("risk-svc", peer, {
        path: "/payout-screenings",
        body: {
          screening_id: screeningId,
          batch_id: batchId,
          programme_id: programmeId,
          amount: wire(amount),
          payees: payees.map((payee) => ({
            transfer_id: payee.transferId,
            beneficiary_id: payee.beneficiaryId,
            number_changed_at: payee.numberChangedAt?.toISOString() ?? null,
          })),
        },
        answer: z.object({
          held: z.array(z.object({ transfer_id: z.string(), rules: z.array(z.string()).min(1) })),
        }),
      });
      return held.map(({ transfer_id, rules }) => ({ transferId: transfer_id, rules }));
    },
  };
}
