# donation-svc

Takes gifts (spec §6). Runs on port 4001 with its own database, `donation_svc`. PayPal's sandbox is the first payment gateway; `src/gateway.ts` says what any other must do.

```sh
npm run dev -w @uplifta/donation-svc   # needs `npm run infra:up` and PayPal's keys in .env
npm test -- --project donation-svc     # needs Docker; PayPal is a stand-in
npm run test:paypal                    # the same gifts in PayPal's real sandbox
npm run tunnel                         # lets PayPal's webhooks reach this machine
```

| Behind the gateway's `/api`         | Who                                      | What                                      |
| ----------------------------------- | ---------------------------------------- | ----------------------------------------- |
| `POST /donations`                   | donors and guests (monthly: donors only) | records a gift and prepares its payment   |
| `POST /donations/:id/confirm`       | whoever gave it                          | takes the money, once the card is entered |
| `GET /donations/:id`                | whoever gave it; finance and auditors    | how it stands                             |
| `GET /donations`                    | donors                                   | their own gifts                           |
| `POST /donations/:id/refund`        | `finance_approver`, with a reason        | gives back all that is left of it         |
| `GET /monthly-gifts`, `/:id/cancel` | donors                                   | see and stop their monthly gifts          |
| `POST /webhooks/paypal`             | PayPal, checked by signature             | tells us to look                          |

## A card gift

1. The app creates the gift. We create PayPal's order and store its id, **before any money can move**.
2. The donor enters their card in PayPal's own fields, and answers 3-D Secure there. We never see the card, only its brand and last four digits.
3. The app calls `confirm`. We check the 3-D Secure result and ask PayPal for the money. The gift is now `processing`.
4. PayPal's webhook arrives, in the sandbox after about ten seconds. We ask PayPal ourselves at about the same time, in case it does not. Only then is it `succeeded`, with a receipt number.

## Rules that keep it right

- **A webhook is a hint.** After its signature is checked, we ask PayPal what is true and apply that, under a lock (`sync` in `src/donations.ts`). Late, repeated, out-of-order and missing webhooks all end the same way.
- **No answer is not a no.** The gift stays `processing` and we ask again. Trying again cannot charge twice: PayPal takes the money for an order once, and refuses a second payment for the same gift.
- **3-D Secure cannot be skipped.** PayPal takes the money even while its question to the donor is open, so `confirm` checks first.
- **Money is announced once**, through the outbox: `donation.succeeded` (with PayPal's fee), `donation.refunded`, `donation.disputed`, `donation.dispute_closed`. The ledger books from these.
- **A dispute takes the gift out of the books at once**, won or not; winning brings it back. A refund that settles a dispute takes nothing a second time.
- **Anything that does not add up stops and logs an error**: another amount than agreed, or a payment for a gift we had canceled.

## Monthly gifts

The first payment saves the card at PayPal; we keep its token. The card is then charged on the same day each month, or the month's last day. A failed month is tried three times, three days apart, then the gift lapses. Months missed because nothing was running are not charged afterwards. The database refuses two payments for one month. When a gift ends, the card is deleted at PayPal.
