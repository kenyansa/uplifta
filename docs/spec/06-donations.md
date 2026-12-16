> Part of the Uplifta spec. [CLAUDE.md](../../CLAUDE.md) holds the always-on rules and the index. Section numbers never change.

## 6. Ingress pipeline — Uplifta Connect

### 6.1 Requirements

- **ING-1** One-off and monthly recurring gifts.
- **ING-2** Donor currencies per §5.1; amount shown and charged in the donor's currency.
- **ING-3** Methods: Visa, Mastercard, Amex, Apple Pay / Google Pay via **PayPal (sandbox)**; SEPA Debit and Bacs as stretch (would need a second gateway); **M-Pesa STK push (Daraja C2B sandbox)** for Kenyan donors, the only method for KES (D17).
- **ING-4** Unrestricted gifts or gifts restricted to a country or programme (e.g. "Malawi", "Emergency response").
- **ING-5** Email receipt with a stable receipt number.
- **ING-6** Donor dashboard: history, receipts, manage recurring gifts, and an impact view (aggregate, anonymised).
- **ING-7** Refunds and disputes: ledger reversal, donor notified, risk signal raised. Who may have a gift back depends on how far it has come (D23, ADR-0007): until a payout uses it, it can go back; after that the donor's request is reviewed by finance, and only the general reserve can pay it.
- **ING-8** Double clicks, network retries and webhook replays never double-charge or double-book.

### 6.2 Gateway integration

- `PaymentGateway` interface: `createIntent`, `confirm`, `refund`, `parseWebhook`, `fetchStatus`.
- Adapters: PayPal first; Daraja C2B second (proves the abstraction across a card gateway and mobile money).
- Donation states: `created → requires_action → processing → succeeded | failed | canceled`; then `refund_pending → refunded`, or `disputed`.
- The webhook decides success, never the browser redirect.

### 6.3 Donor-side risk

- Card-testing defence: velocity per IP / fingerprint / email; many small declines → block.
- Unusual amount for a new donor → 3-D Secure / manual review.
- Sanctions screening of large donors against a mock list.
