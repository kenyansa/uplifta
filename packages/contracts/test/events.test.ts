import { money } from "@uplifta/money";
import { describe, expect, it } from "vitest";
import {
  AuditRecordedV1,
  ContractError,
  DonationSucceededV1,
  DonationDisputeClosedV1,
  DonationDisputedV1,
  DonationRefundedV1,
  DonationSucceededV2,
  DonationSucceededV3,
  GrievanceChangedV1,
  ReconCaseChangedV1,
  ReconRunCompletedV1,
  RiskCaseChangedV1,
  LedgerEntryPostedV1,
  PayoutTransferChangedV3,
  createEvent,
  encodeEvent,
  events,
  uuidV7,
  type EventOf,
  type NewEventFields,
} from "../src/index.ts";

const common = {
  producer: "test-svc",
  trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
  aggregate_id: "agg-1",
  aggregate_version: 1,
};

const donation: NewEventFields<typeof DonationSucceededV2> = {
  ...common,
  producer: "donation-svc",
  payload: {
    donation_id: uuidV7(),
    donor_id: uuidV7(),
    amount: money(5000n, "GBP"),
    gateway: "paypal",
    gateway_reference: "2FB04508RA686960W",
    method: "card",
    schedule: "one_off",
    restriction: { kind: "country", country: "MW" },
    receipt_number: "UPL-2026-000123",
  },
};

const ledgerLine = (
  account: string,
  side: "debit" | "credit",
  amount: bigint,
  ccy: "GBP" | "USD",
) => ({
  account,
  side,
  amount: money(amount, ccy),
});

const entry: NewEventFields<typeof LedgerEntryPostedV1> = {
  ...common,
  producer: "ledger-svc",
  payload: {
    entry_id: uuidV7(),
    source_type: "donation",
    source_id: uuidV7(),
    posting_kind: "donation_received",
    fx_rate_id: null,
    lines: [
      ledgerLine("gateway_receivable:GBP", "debit", 5000n, "GBP"),
      ledgerLine("unallocated_donations:GBP", "credit", 5000n, "GBP"),
    ],
  },
};

const audit: NewEventFields<typeof AuditRecordedV1> = {
  ...common,
  producer: "payout-svc",
  payload: {
    actor: { type: "user", id: "usr_finance_approver_1" },
    action: "payout_batch.approved",
    target: { type: "payout_batch", id: uuidV7() },
    before_hash: "a".repeat(64),
    after_hash: "b".repeat(64),
    reason: null,
  },
};

const withPayload = <T extends { payload: object }>(fields: T, patch: object): T => ({
  ...fields,
  payload: { ...fields.payload, ...patch },
});

function rejects(fn: () => unknown): void {
  expect(fn).toThrow(ContractError);
}

const reversal = {
  donation_id: donation.payload.donation_id,
  donor_id: donation.payload.donor_id,
  gateway: "paypal" as const,
  gateway_reference: "PP-1",
};
const envelopeOf = ({ producer, trace_id, aggregate_id }: typeof donation) => ({
  producer,
  trace_id,
  aggregate_id,
  aggregate_version: 3,
});
const refund: NewEventFields<typeof DonationRefundedV1> = {
  ...envelopeOf(donation),
  payload: {
    ...reversal,
    refund_id: uuidV7(),
    amount: money(500n, "GBP"),
    fee_returned: money(0n, "GBP"),
  },
};
const dispute: NewEventFields<typeof DonationDisputedV1> = {
  ...envelopeOf(donation),
  payload: { ...reversal, dispute_id: uuidV7(), amount: money(500n, "GBP") },
};
const disputeClosed: NewEventFields<typeof DonationDisputeClosedV1> = {
  ...envelopeOf(donation),
  payload: {
    ...reversal,
    dispute_id: uuidV7(),
    outcome: "lost",
    reinstated: money(0n, "GBP"),
  },
};

describe("the event registry", () => {
  it("holds exactly the events defined so far, each on its spec 12 topic", () => {
    expect(events.definitions.map((d) => [d.type, d.version, d.topic])).toEqual([
      ["donation.succeeded", 1, "donation.events"],
      ["donation.succeeded", 2, "donation.events"],
      ["donation.succeeded", 3, "donation.events"],
      ["donation.refunded", 1, "donation.events"],
      ["donation.refund_failed", 1, "donation.events"],
      ["donation.disputed", 1, "donation.events"],
      ["donation.dispute_closed", 1, "donation.events"],
      ["donation.payment_declined", 1, "donation.events"],
      ["allocation.made", 1, "allocation.events"],
      ["allocation.reversed", 1, "allocation.events"],
      ["ledger.entry.posted", 1, "ledger.entries"],
      ["audit.recorded", 1, "audit.events"],
      ["risk.decision_made", 1, "risk.decisions"],
      ["risk.case_changed", 1, "risk.decisions"],
      ["registry.beneficiary_changed", 1, "registry.beneficiary.events"],
      ["registry.beneficiary_enrolled", 1, "registry.beneficiary.events"],
      ["registry.beneficiary_enrolled", 2, "registry.beneficiary.events"],
      ["registry.photo_checked", 1, "registry.beneficiary.events"],
      ["registry.payout_number_registered", 1, "registry.beneficiary.events"],
      ["payout.batch_changed", 1, "payout.batch.events"],
      ["payout.transfer_changed", 1, "payout.transfer.events"],
      ["payout.transfer_changed", 2, "payout.transfer.events"],
      ["payout.transfer_changed", 3, "payout.transfer.events"],
      ["grievance.changed", 1, "grievance.events"],
      ["recon.case_changed", 1, "recon.exceptions"],
      ["recon.run_completed", 1, "recon.exceptions"],
    ]);
  });

  it.each([
    ["donation.succeeded", DonationSucceededV2, donation],
    ["donation.succeeded", DonationSucceededV3, withPayload(donation, { fee: money(0n, "GBP") })],
    ["donation.refunded", DonationRefundedV1, refund],
    ["donation.disputed", DonationDisputedV1, dispute],
    ["donation.dispute_closed", DonationDisputeClosedV1, disputeClosed],
    ["ledger.entry.posted", LedgerEntryPostedV1, entry],
    ["audit.recorded", AuditRecordedV1, audit],
  ] as const)("%s round-trips through JSON exactly", (_, definition, fields) => {
    const event = createEvent(definition, fields as never) as EventOf<typeof definition>;
    const json = JSON.stringify(encodeEvent(definition, event as never));
    expect(events.parse(JSON.parse(json))).toEqual(event);
  });
});

describe("donation.succeeded v2", () => {
  it("accepts a gift in any donor currency, with each kind of restriction", () => {
    for (const restriction of [
      { kind: "unrestricted" },
      { kind: "country", country: "KE" },
      { kind: "programme", programme_id: uuidV7() },
    ] as const) {
      expect(() =>
        createEvent(DonationSucceededV2, withPayload(donation, { restriction })),
      ).not.toThrow();
    }
    expect(() =>
      createEvent(DonationSucceededV2, withPayload(donation, { amount: money(5000n, "JPY") })),
    ).not.toThrow();
  });

  it("rejects a payout-only currency as a gift", () => {
    rejects(() =>
      createEvent(DonationSucceededV2, withPayload(donation, { amount: money(5000n, "UGX") })),
    );
  });

  it("rejects a zero or negative gift", () => {
    rejects(() =>
      createEvent(DonationSucceededV2, withPayload(donation, { amount: money(0n, "GBP") })),
    );
    rejects(() =>
      createEvent(DonationSucceededV2, withPayload(donation, { amount: money(-1n, "GBP") })),
    );
  });

  it("rejects a restriction to a country we do not pay out in", () => {
    rejects(() =>
      createEvent(
        DonationSucceededV2,
        withPayload(donation, { restriction: { kind: "country", country: "NG" } }),
      ),
    );
  });

  it("rejects an unknown gateway or method, and a malformed receipt number", () => {
    rejects(() => createEvent(DonationSucceededV2, withPayload(donation, { gateway: "stripe" })));
    rejects(() => createEvent(DonationSucceededV2, withPayload(donation, { method: "cash" })));
    rejects(() =>
      createEvent(DonationSucceededV2, withPayload(donation, { receipt_number: "123" })),
    );
  });

  it("differs from version 1 only in the gateways it allows", () => {
    const v1 = { ...donation, payload: { ...donation.payload, gateway: "stripe" as const } };
    expect(createEvent(DonationSucceededV1, v1).version).toBe(1);
    expect(createEvent(DonationSucceededV2, donation).version).toBe(2);
    rejects(() => createEvent(DonationSucceededV1, donation as never));
  });
});

describe("ledger.entry.posted v1 (LED-1: per currency, debits = credits)", () => {
  it("accepts a balanced entry", () => {
    expect(() => createEvent(LedgerEntryPostedV1, entry)).not.toThrow();
  });

  it("accepts an FX conversion balanced per currency through fx_clearing", () => {
    const fx = withPayload(entry, {
      posting_kind: "fx_conversion",
      fx_rate_id: "rate_2026-12-14_GBPUSD",
      lines: [
        ledgerLine("unallocated_donations:GBP", "debit", 5000n, "GBP"),
        ledgerLine("fx_clearing:GBP", "credit", 5000n, "GBP"),
        ledgerLine("fx_clearing:USD", "debit", 6367n, "USD"),
        ledgerLine("programme_fund:malawi-emergency", "credit", 6367n, "USD"),
      ],
    });
    expect(() => createEvent(LedgerEntryPostedV1, fx)).not.toThrow();
  });

  it("rejects an entry that does not balance", () => {
    rejects(() =>
      createEvent(
        LedgerEntryPostedV1,
        withPayload(entry, {
          lines: [
            ledgerLine("gateway_receivable:GBP", "debit", 5000n, "GBP"),
            ledgerLine("unallocated_donations:GBP", "credit", 4999n, "GBP"),
          ],
        }),
      ),
    );
  });

  it("rejects an entry balanced in total but not per currency", () => {
    rejects(() =>
      createEvent(
        LedgerEntryPostedV1,
        withPayload(entry, {
          lines: [
            ledgerLine("gateway_receivable:GBP", "debit", 5000n, "GBP"),
            ledgerLine("unallocated_donations:USD", "credit", 5000n, "USD"),
          ],
        }),
      ),
    );
  });

  it("rejects fewer than two lines, and non-positive line amounts", () => {
    rejects(() =>
      createEvent(
        LedgerEntryPostedV1,
        withPayload(entry, { lines: [ledgerLine("a:GBP", "debit", 1n, "GBP")] }),
      ),
    );
    rejects(() =>
      createEvent(
        LedgerEntryPostedV1,
        withPayload(entry, {
          lines: [
            ledgerLine("a:GBP", "debit", 0n, "GBP"),
            ledgerLine("b:GBP", "credit", 0n, "GBP"),
          ],
        }),
      ),
    );
  });
});

describe("audit.recorded v1", () => {
  it("accepts a record with or without hashes and a reason", () => {
    expect(() => createEvent(AuditRecordedV1, audit)).not.toThrow();
    expect(() =>
      createEvent(
        AuditRecordedV1,
        withPayload(audit, { before_hash: null, reason: "Detokenised phone for payout dispatch" }),
      ),
    ).not.toThrow();
  });

  it("rejects an unknown actor type, a malformed action or hash, and a long reason", () => {
    rejects(() =>
      createEvent(AuditRecordedV1, withPayload(audit, { actor: { type: "robot", id: "x" } })),
    );
    rejects(() => createEvent(AuditRecordedV1, withPayload(audit, { action: "Approved" })));
    rejects(() => createEvent(AuditRecordedV1, withPayload(audit, { after_hash: "abc" })));
    rejects(() => createEvent(AuditRecordedV1, withPayload(audit, { reason: "x".repeat(501) })));
  });
});

describe("a payment's change, version 3", () => {
  const transfer: NewEventFields<typeof PayoutTransferChangedV3> = {
    ...common,
    producer: "payout-svc",
    payload: {
      transfer_id: uuidV7(),
      batch_id: uuidV7(),
      programme_id: uuidV7(),
      cycle_id: uuidV7(),
      beneficiary_id: uuidV7(),
      country: "KE",
      rail: "mpesa-ke",
      amount: money(300_000n, "KES"),
      status: "booked",
      reason: null,
      attempts: [
        {
          attempt_id: uuidV7(),
          number: 1,
          reference: "6f1c2a9e-3b7d-4c51-9e0a-2d8f4b6a1c37",
          status: "failed",
          rail_id: null,
        },
        {
          attempt_id: uuidV7(),
          number: 2,
          reference: "b2e4d6f8-1a3c-4e5f-8a7b-9c0d1e2f3a4b",
          status: "confirmed",
          rail_id: "SBX0012345",
        },
      ],
    },
  };

  it("carries every attempt, with our reference and the rail's id, for reconciliation", () => {
    const made = createEvent(PayoutTransferChangedV3, transfer);
    const read = events.parse(
      JSON.parse(JSON.stringify(encodeEvent(PayoutTransferChangedV3, made))),
    );
    expect(read).toMatchObject({ version: 3, payload: { attempts: transfer.payload.attempts } });
  });

  it("refuses two attempts with one number or one reference", () => {
    const [first, second] = transfer.payload.attempts;
    if (first === undefined || second === undefined) throw new Error("two attempts");
    for (const attempts of [
      [first, { ...second, number: 1 }],
      [first, { ...second, reference: first.reference }],
    ]) {
      expect(() =>
        createEvent(PayoutTransferChangedV3, withPayload(transfer, { attempts })),
      ).toThrow(ContractError);
    }
  });
});

describe("grievance.changed v1", () => {
  const grievance = {
    grievance_id: uuidV7(),
    kind: "not_received",
    channel: "ussd",
    country: "KE",
    status: "open",
    beneficiary_id: uuidV7(),
    holding: true,
  } as const;
  const parse = (payload: object) => GrievanceChangedV1.schema.shape.payload.safeParse(payload);

  it("names the beneficiary of a grievance about a payment, and whether it holds them", () => {
    expect(parse(grievance).success).toBe(true);
    expect(parse({ ...grievance, beneficiary_id: null, holding: false }).success).toBe(true);
  });

  it("never names whom an allegation against staff concerns, nor carries what was said", () => {
    expect(parse({ ...grievance, kind: "staff_misconduct" }).success).toBe(false);
    expect(parse({ ...grievance, kind: "staff_misconduct", beneficiary_id: null }).success).toBe(
      true,
    );
    expect(parse({ ...grievance, description: "They took my money" }).success).toBe(false);
    expect(parse({ ...grievance, phone: "+254700000000" }).success).toBe(false);
  });
});

describe("risk.case_changed v1", () => {
  const fraudCase = {
    case_id: uuidV7(),
    programme_id: uuidV7(),
    country: "MW",
    subject_type: "officer",
    status: "open",
    fraud: null,
    fraud_beneficiary_ids: [],
  } as const;
  const parse = (payload: object) => RiskCaseChangedV1.schema.shape.payload.safeParse(payload);

  it("names, by id, only those found to be fraud", () => {
    expect(parse(fraudCase).success).toBe(true);
    const confirmed = { ...fraudCase, status: "confirmed", fraud: true };
    expect(parse({ ...confirmed, fraud_beneficiary_ids: [uuidV7()] }).success).toBe(true);
    expect(parse({ ...fraudCase, fraud_beneficiary_ids: [uuidV7()] }).success).toBe(false);
    expect(
      parse({ ...fraudCase, status: "closed", fraud: false, fraud_beneficiary_ids: [uuidV7()] })
        .success,
    ).toBe(false);
  });

  it("has a finding once, and only once, the case is no longer being looked into", () => {
    expect(parse({ ...fraudCase, status: "closed", fraud: false }).success).toBe(true);
    expect(parse({ ...fraudCase, status: "closed" }).success).toBe(false);
    expect(parse({ ...fraudCase, status: "investigating", fraud: true }).success).toBe(false);
  });

  it("never names the officer or carries the signals' details", () => {
    expect(parse({ ...fraudCase, subject_id: "officer-7" }).success).toBe(false);
    expect(parse({ ...fraudCase, analyst: "risk-1" }).success).toBe(false);
  });
});

describe("recon.case_changed v1", () => {
  const reconCase = {
    case_id: uuidV7(),
    kind: "missing_on_rail",
    rail: "mpesa-ke",
    day: "2026-12-21",
    amount: { amount_minor: "300000", currency: "KES" },
    status: "open",
    due_at: "2026-12-22T15:00:00.000Z",
    resolution: null,
  } as const;
  const parse = (payload: object) => ReconCaseChangedV1.schema.shape.payload.safeParse(payload);

  it("is resolved one way or another, and only then", () => {
    expect(parse(reconCase).success).toBe(true);
    expect(parse({ ...reconCase, status: "resolved", resolution: "adjusted" }).success).toBe(true);
    expect(parse({ ...reconCase, status: "resolved" }).success).toBe(false);
    expect(parse({ ...reconCase, status: "taken", resolution: "explained" }).success).toBe(false);
  });

  it("is in a payout currency, on a known rail, and keeps the owner and reason to itself", () => {
    expect(parse({ ...reconCase, amount: { amount_minor: "100", currency: "GBP" } }).success).toBe(
      false,
    );
    expect(parse({ ...reconCase, rail: "paypal" }).success).toBe(false);
    expect(parse({ ...reconCase, owner: "finance-1" }).success).toBe(false);
    expect(parse({ ...reconCase, reason: "Known delay" }).success).toBe(false);
  });
});

describe("recon.run_completed v1", () => {
  const run = {
    rail: "mtn-ug",
    day: "2026-12-21",
    items: 12,
    matched: 11,
    exceptions: 1,
    matched_at: "2026-12-22T02:00:00.000Z",
  } as const;
  const parse = (payload: object) => ReconRunCompletedV1.schema.shape.payload.safeParse(payload);

  it("never matches more than there are", () => {
    expect(parse(run).success).toBe(true);
    expect(parse({ ...run, matched: 13 }).success).toBe(false);
    expect(parse({ ...run, day: "21/12/2026" }).success).toBe(false);
  });
});
