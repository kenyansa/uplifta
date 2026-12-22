// A small story told in events, as the services tell it: two gifts, two
// programmes, families enrolled, approved and paid, a fraud case and a
// reconciliation. Every figure the tests expect follows from it.
import { randomBytes } from "node:crypto";
import type { events } from "@uplifta/contracts";
import {
  AllocationMadeV1,
  BeneficiaryChangedV1,
  BeneficiaryEnrolledV2,
  DonationSucceededV3,
  LedgerEntryPostedV1,
  PayoutTransferChangedV3,
  ReconCaseChangedV1,
  ReconRunCompletedV1,
  RiskCaseChangedV1,
  RiskDecisionMadeV1,
  createEvent,
  uuidV7,
  type EventOf,
} from "@uplifta/contracts";
import { money, type Money } from "@uplifta/money";

export type Story = EventOf<(typeof events)["definitions"][number]>[];

const trace = () => randomBytes(16).toString("hex");
const DAY = 86_400_000;
export const START = Date.parse("2026-12-01T08:00:00.000Z");
const at = (days: number) => new Date(START + days * DAY).toISOString();

interface Line {
  account: string;
  side: "debit" | "credit";
  amount: Money;
}
let entries = 0;
const entry = (
  sourceType: string,
  postingKind: string,
  lines: Line[],
  when: number,
  fxRateId: string | null = null,
) =>
  createEvent(LedgerEntryPostedV1, {
    producer: "ledger-svc",
    trace_id: trace(),
    aggregate_id: uuidV7(),
    aggregate_version: 1,
    occurred_at: at(when),
    payload: {
      entry_id: uuidV7(),
      source_type: sourceType,
      source_id: `s-${String(++entries)}`,
      posting_kind: postingKind,
      fx_rate_id: fxRateId,
      lines,
    },
  });
const move = (from: string, to: string, amount: Money): Line[] => [
  { account: from, side: "debit", amount },
  { account: to, side: "credit", amount },
];

export interface Cast {
  donors: { gbp: string; usd: string };
  gifts: { gbp: string; usd: string };
  programmes: { ke: string; mw: string };
  kenyans: string[];
  malawians: string[];
  fraudster: string;
}

/**
 * Twelve families in Kenya, eleven paid and one whose payment failed; three
 * in Malawi, all paid, one later found to be fraud. A GBP gift funds Kenya,
 * a USD gift Malawi.
 */
export function story(): { cast: Cast; events: Story } {
  const cast: Cast = {
    donors: { gbp: uuidV7(), usd: uuidV7() },
    gifts: { gbp: uuidV7(), usd: uuidV7() },
    programmes: { ke: uuidV7(), mw: uuidV7() },
    kenyans: Array.from({ length: 12 }, () => uuidV7()),
    malawians: Array.from({ length: 3 }, () => uuidV7()),
    fraudster: "",
  };
  cast.fraudster = cast.malawians[0] ?? "";
  const out: Story = [];
  const { ke, mw } = cast.programmes;

  // Two gifts, with their fees.
  for (const [donation, donor, amount, fee] of [
    [cast.gifts.gbp, cast.donors.gbp, money(10_000n, "GBP"), money(320n, "GBP")],
    [cast.gifts.usd, cast.donors.usd, money(5_000n, "USD"), money(175n, "USD")],
  ] as const) {
    out.push(
      createEvent(DonationSucceededV3, {
        producer: "donation-svc",
        trace_id: trace(),
        aggregate_id: donation,
        aggregate_version: 1,
        occurred_at: at(0),
        payload: {
          donation_id: donation,
          donor_id: donor,
          amount,
          gateway_reference: `ref-${donation}`,
          method: "card",
          schedule: "one_off",
          restriction: { kind: "unrestricted" },
          receipt_number: "UPL-2026-000123",
          gateway: "paypal",
          fee,
        },
      }),
      entry(
        "donation",
        "received",
        [
          ...move(
            `gateway_receivable:${amount.currency}`,
            `unallocated_donations:${amount.currency}`,
            amount,
          ),
          ...move(
            `processing_fees:${amount.currency}`,
            `gateway_receivable:${amount.currency}`,
            fee,
          ),
        ],
        0,
      ),
    );
  }
  // A risk decision: on a topic Insights reads, but not one it uses.
  out.push(
    createEvent(RiskDecisionMadeV1, {
      producer: "risk-svc",
      trace_id: trace(),
      aggregate_id: uuidV7(),
      aggregate_version: 1,
      occurred_at: at(0),
      payload: {
        screening_id: uuidV7(),
        donation_id: cast.gifts.gbp,
        stage: "payment",
        outcome: "allow",
        rules: [],
        late: false,
      },
    }),
  );

  // £100 becomes $126 for Kenya; $50 goes to Malawi.
  const allocate = (
    programme: string,
    country: "KE" | "MW",
    donation: string,
    given: Money,
    funded: Money,
  ) => {
    const allocation = uuidV7();
    const fx = given.currency === "USD" ? null : "rate-gbp-usd-1";
    out.push(
      createEvent(AllocationMadeV1, {
        producer: "ledger-svc",
        trace_id: trace(),
        aggregate_id: allocation,
        aggregate_version: 1,
        occurred_at: at(1),
        payload: {
          allocation_id: allocation,
          programme_id: programme,
          country,
          amount: given,
          fund_amount: funded,
          fx_rate_id: fx,
          gifts: [{ donation_id: donation, amount: given, fund_amount: funded }],
        },
      }),
      entry(
        "allocation",
        "allocated",
        fx === null
          ? move(`unallocated_donations:USD`, `programme_fund:${programme}`, funded)
          : [
              ...move(`unallocated_donations:${given.currency}`, "fx_clearing", given),
              ...move("fx_clearing", `programme_fund:${programme}`, funded),
            ],
        1,
        fx,
      ),
    );
  };
  allocate(ke, "KE", cast.gifts.gbp, money(10_000n, "GBP"), money(12_600n, "USD"));
  allocate(mw, "MW", cast.gifts.usd, money(5_000n, "USD"), money(5_000n, "USD"));

  // Families: enrolled on day 1, verified on day 2, approved on day 3.
  const enrol = (programme: string, country: "KE" | "MW", id: string) => {
    out.push(
      createEvent(BeneficiaryEnrolledV2, {
        producer: "registry-svc",
        trace_id: trace(),
        aggregate_id: id,
        aggregate_version: 1,
        occurred_at: at(1),
        payload: {
          beneficiary_id: id,
          programme_id: programme,
          country,
          officer_id: "officer-1",
          enrolled_at: at(1),
          recorded_at: at(1),
          outside_area: false,
          same_point: [],
        },
      }),
    );
    for (const [status, previous, day, version] of [
      ["enrolled", null, 1, 2],
      ["verified", "enrolled", 2, 3],
      ["eligible", "verified", 2.5, 4],
      ["approved", "eligible", 3, 5],
    ] as const) {
      out.push(
        createEvent(BeneficiaryChangedV1, {
          producer: "registry-svc",
          trace_id: trace(),
          aggregate_id: id,
          aggregate_version: version,
          occurred_at: at(day),
          payload: {
            beneficiary_id: id,
            programme_id: programme,
            country,
            status,
            previous_status: previous,
            review_reasons: [],
          },
        }),
      );
    }
  };
  for (const id of cast.kenyans) enrol(ke, "KE", id);
  for (const id of cast.malawians) enrol(mw, "MW", id);
  // Censused only: counted, never enrolled.
  const counted = uuidV7();
  out.push(
    createEvent(BeneficiaryChangedV1, {
      producer: "registry-svc",
      trace_id: trace(),
      aggregate_id: counted,
      aggregate_version: 1,
      occurred_at: at(1),
      payload: {
        beneficiary_id: counted,
        programme_id: ke,
        country: "KE",
        status: "censused",
        previous_status: null,
        review_reasons: [],
      },
    }),
  );

  // Paid on day 5 (Kenya, $10 = KES 1,290 each) and day 4 (Malawi, $10 = MWK 17,350 each).
  out.push(
    entry(
      "payout_reservation",
      "funds_reserved",
      move(`programme_fund:${ke}`, `payout_reserved:${ke}`, money(12_000n, "USD")),
      4,
    ),
    entry(
      "payout_reservation",
      "funds_reserved",
      move(`programme_fund:${mw}`, `payout_reserved:${mw}`, money(3_000n, "USD")),
      4,
    ),
  );
  const pay = (
    programme: string,
    country: "KE" | "MW",
    rail: "mpesa-ke" | "airtel-mw",
    id: string,
    local: Money,
    day: number,
    failed = false,
  ) => {
    const transfer = uuidV7();
    const statuses = failed
      ? (["submitted", "failed", "reserve_released"] as const)
      : (["submitted", "confirmed", "booked"] as const);
    statuses.forEach((status, i) => {
      out.push(
        createEvent(PayoutTransferChangedV3, {
          producer: "payout-svc",
          trace_id: trace(),
          aggregate_id: transfer,
          aggregate_version: i + 1,
          occurred_at: at(day + i * 0.01),
          payload: {
            transfer_id: transfer,
            batch_id: uuidV7(),
            programme_id: programme,
            cycle_id: uuidV7(),
            beneficiary_id: id,
            country,
            rail,
            amount: local,
            status,
            reason: status === "failed" ? "rail_rejected" : null,
            attempts: [],
          },
        }),
      );
    });
    const ten = money(1_000n, "USD");
    out.push(
      entry(
        "payout_attempt",
        "reservation_closed",
        failed
          ? move(`payout_reserved:${programme}`, `programme_fund:${programme}`, ten)
          : [
              ...move(`payout_reserved:${programme}`, "fx_clearing", ten),
              ...move("fx_clearing", `rail_float:${rail}:${local.currency}`, local),
            ],
        day + 0.02,
        failed ? null : `rate-${local.currency}`,
      ),
    );
  };
  cast.kenyans.forEach((id, i) => {
    pay(ke, "KE", "mpesa-ke", id, money(129_000n, "KES"), 5, i === cast.kenyans.length - 1);
  });
  for (const id of cast.malawians) pay(mw, "MW", "airtel-mw", id, money(17_350n, "MWK"), 4);

  // One of the Malawians is found to be fraud; a Kenyan case is still open.
  const fraudCase = uuidV7();
  for (const [status, fraud, ids, version] of [
    ["open", null, [], 1],
    ["investigating", null, [], 2],
    ["confirmed", true, [cast.fraudster], 3],
  ] as const) {
    out.push(
      createEvent(RiskCaseChangedV1, {
        producer: "risk-svc",
        trace_id: trace(),
        aggregate_id: fraudCase,
        aggregate_version: version,
        occurred_at: at(6),
        payload: {
          case_id: fraudCase,
          programme_id: mw,
          country: "MW",
          subject_type: "officer",
          status,
          fraud,
          fraud_beneficiary_ids: [...ids],
        },
      }),
    );
  }
  const openCase = uuidV7();
  out.push(
    createEvent(RiskCaseChangedV1, {
      producer: "risk-svc",
      trace_id: trace(),
      aggregate_id: openCase,
      aggregate_version: 1,
      occurred_at: at(6),
      payload: {
        case_id: openCase,
        programme_id: ke,
        country: "KE",
        subject_type: "beneficiary",
        status: "open",
        fraud: null,
        fraud_beneficiary_ids: [],
      },
    }),
  );

  // M-Pesa's day 5 is matched twice; the later run finds one more.
  for (const [matched, version] of [
    [9, 1],
    [10, 2],
  ] as const) {
    out.push(
      createEvent(ReconRunCompletedV1, {
        producer: "recon-svc",
        trace_id: trace(),
        aggregate_id: `mpesa-ke:${at(5).slice(0, 10)}`,
        aggregate_version: version,
        occurred_at: at(6),
        payload: {
          rail: "mpesa-ke",
          day: at(5).slice(0, 10),
          items: 11,
          matched,
          exceptions: 11 - matched,
          matched_at: at(6),
        },
      }),
    );
  }
  const reconCase = uuidV7();
  out.push(
    createEvent(ReconCaseChangedV1, {
      producer: "recon-svc",
      trace_id: trace(),
      aggregate_id: reconCase,
      aggregate_version: 1,
      occurred_at: at(6),
      payload: {
        case_id: reconCase,
        kind: "missing_on_rail",
        rail: "mpesa-ke",
        day: at(5).slice(0, 10),
        amount: money(129_000n, "KES"),
        status: "open",
        due_at: at(9),
        resolution: null,
      },
    }),
  );
  return { cast, events: out };
}
