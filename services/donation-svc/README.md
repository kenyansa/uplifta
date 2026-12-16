# donation-svc

Takes gifts (spec §6). Runs on port 4001 with its own database, `donation_svc`. Cards go through PayPal, gifts in KES through M-Pesa (Safaricom's Daraja), both in their sandboxes. `src/gateway.ts` says what a payment gateway must do.

```sh
npm run dev -w @uplifta/donation-svc   # needs `npm run infra:up`, and PayPal's and Daraja's keys in .env
npm test -- --project donation-svc     # needs Docker; both gateways are stand-ins
npm run test:paypal                    # the same gifts in PayPal's real sandbox
npm run test:daraja                    # an M-Pesa prompt in Safaricom's real sandbox
npm run tunnel                         # lets webhooks and callbacks reach this machine
```

| Behind the gateway's `/api`         | Who                                      | What                                             |
| ----------------------------------- | ---------------------------------------- | ------------------------------------------------ |
| `POST /donations`                   | donors and guests (monthly: donors only) | records a gift and prepares its payment          |
| `POST /donations/:id/confirm`       | whoever gave it                          | takes the money, once the card or phone is given |
| `GET /donations/:id`                | whoever gave it; finance and auditors    | how it stands                                    |
| `GET /donations`                    | donors                                   | their own gifts                                  |
| `POST /donations/:id/refund`        | `finance_approver`, with a reason        | gives back all that is left of it                |
| `GET /monthly-gifts`, `/:id/cancel` | donors                                   | see and stop their monthly gifts                 |
| `POST /webhooks/paypal`             | PayPal, checked by signature             | tells us to look                                 |
| `POST /webhooks/daraja/:id/:secret` | Safaricom, checked by the secret         | tells us how a gift ended                        |

## A card gift

1. The app creates the gift. We create PayPal's order and store its id, **before any money can move**.
2. The donor enters their card in PayPal's own fields, and answers 3-D Secure there. We never see the card, only its brand and last four digits.
3. The app calls `confirm`. We check the 3-D Secure result and ask PayPal for the money. The gift is now `processing`.
4. PayPal's webhook arrives, in the sandbox after about ten seconds. We ask PayPal ourselves at about the same time, in case it does not. Only then is it `succeeded`, with a receipt number.

## An M-Pesa gift

1. The app creates the gift, in KES and whole shillings. Safaricom hears nothing of it yet.
2. The app calls `confirm` with the donor's `phone`. We ask Safaricom to prompt it, and the donor enters their PIN there. The number is passed on and **never stored**. In this demo only Safaricom's test number is accepted.
3. Safaricom calls us back with the result. If no call comes within 90 seconds, when the prompt has gone, we ask. Only then is it `succeeded`.

It differs from a card gift in four ways:

- **The donor is never prompted twice for one gift.** Safaricom has no protection against that, and they might pay twice. If its answer is lost, the gift stays `processing` until the callback comes. After a day it is logged as an error for a person, who can find it on Safaricom's statement by the account reference: `UPL` and the last nine characters of the donation id.
- **The callback decides**, because it knows the amount and the receipt, and the status query does not. It is not signed, so every gift has its own callback address with a secret in it. The amount and the payment must be those we asked for.
- **Safaricom's id for a payment ends with the donor's phone number.** It is stored encrypted, and events carry another id.
- **No monthly gifts**, because each payment needs the PIN, and **no refunds from here yet**: those need the reversal API and its operator credentials (PLAN 2.7).

## Rules that keep it right

- **PayPal's webhook is a hint.** After its signature is checked, we ask PayPal what is true and apply that, under a lock (`sync` in `src/donations.ts`). Late, repeated, out-of-order and missing webhooks all end the same way.
- **No answer is not a no.** The gift stays `processing` and we ask again. Trying again with a card cannot charge twice: PayPal takes the money for an order once, and refuses a second payment for the same gift.
- **3-D Secure cannot be skipped.** PayPal takes the money even while its question to the donor is open, so `confirm` checks first.
- **Money is announced once**, through the outbox: `donation.succeeded` (with PayPal's fee), `donation.refunded`, `donation.disputed`, `donation.dispute_closed`. The ledger books from these.
- **A dispute takes the gift out of the books at once**, won or not; winning brings it back. A refund that settles a dispute takes nothing a second time.
- **Anything that does not add up stops and logs an error**: another amount than agreed, or a payment for a gift we had canceled.

## Monthly gifts

The first payment saves the card at PayPal; we keep its token. The card is then charged on the same day each month, or the month's last day. A failed month is tried three times, three days apart, then the gift lapses. Months missed because nothing was running are not charged afterwards. The database refuses two payments for one month. When a gift ends, the card is deleted at PayPal.
