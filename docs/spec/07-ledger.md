> Part of the Uplifta spec. [CLAUDE.md](../../CLAUDE.md) holds the always-on rules and the index. Section numbers never change.

## 7. Ledger

- **LED-1** Double-entry: ≥ 2 lines per journal entry; **per currency, debits = credits**, enforced by a deferred constraint trigger, not only app code.
- **LED-2** Accounts include `gateway_receivable:{ccy}`, `bank_cash:{ccy}`, `unallocated_donations:{ccy}`, `programme_fund:{programme}`, `payout_reserved:{programme}`, `rail_float:{rail}:{ccy}`, `processing_fees:{ccy}`, `fx_clearing`, `fx_gain_loss`, `fx_rounding`, `refund_clearing:{ccy}`, `general_reserve:{ccy}`, `fee_adjustments:{ccy}`.
- **LED-3** Balances derive from entries; a cached `account_balances` row is updated in the same transaction and checked nightly against the full sum.
- **LED-4** FX conversions are paired entries through `fx_clearing`, with the rate ID.
- **LED-5** Reservation: batch funding moves `programme_fund → payout_reserved`; success moves `payout_reserved → rail_float`; a payment that is given up releases (D27).
- **LED-6** Fund and float accounts never go below zero (checked under lock).
- **LED-7** Reports: trial balance, programme fund statement, donated vs. delivered per programme, cost per dollar delivered.
- **LED-8** Refunds are held first (ADR-0007): in one transaction and under the fund's lock, the gift leaves its programme and moves to `refund_clearing`. Payouts use a programme's gifts oldest first, which decides whether a gift has been disbursed. Fees lost on refunds go to `fee_adjustments`.
