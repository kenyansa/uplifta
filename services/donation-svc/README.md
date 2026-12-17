# donation-svc

Takes gifts (spec §6). Runs on port 4001 with its own database, `donation_svc`. Cards go through PayPal, gifts in KES through M-Pesa (Safaricom's Daraja), both in their sandboxes. `src/gateway.ts` says what a payment gateway must do.

```sh
npm run dev -w @uplifta/donation-svc   # needs `npm run infra:up`, PayPal's and Daraja's keys in .env, and ledger-svc for refunds and risk-svc
npm test -- --project donation-svc     # needs Docker; both gateways are stand-ins
npm run test:paypal                    # the same gifts in PayPal's real sandbox
npm run test:daraja                    # an M-Pesa prompt and a refund in Safaricom's real sandbox
npm run tunnel                         # lets webhooks and callbacks reach this machine
```

| Behind the gateway's `/api`          | Who                                      | What                                             |
| ------------------------------------ | ---------------------------------------- | ------------------------------------------------ |
| `POST /donations`                    | donors and guests (monthly: donors only) | records a gift and prepares its payment          |
| `POST /donations/:id/confirm`        | whoever gave it                          | takes the money, once the card or phone is given |
| `GET /donations/:id`                 | whoever gave it; finance and auditors    | how it stands                                    |
| `GET /donations`                     | donors                                   | their own gifts                                  |
| `POST /donations/:id/refund`         | `finance_approver`, with a reason        | gives back all that is left of it                |
| `GET /donations/:id/refund-request`  | the donor                                | what happens if they ask for it back now         |
| `POST /donations/:id/refund-request` | the donor                                | gives it back, or asks finance to look           |
| `GET /refund-requests`               | finance and auditors                     | what waits for a decision                        |
| `POST /refund-requests/:id/decline`  | `finance_approver`, with a reason        | says no; refunding the gift says yes             |
| `GET /monthly-gifts`, `/:id/cancel`  | donors                                   | see and stop their monthly gifts                 |
| `POST /webhooks/paypal`              | PayPal, checked by signature             | tells us to look                                 |
| `POST /webhooks/daraja/:id/:secret`  | Safaricom, checked by the secret         | tells us how a gift ended                        |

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
- **No monthly gifts**, because each payment needs the PIN.

## Is it safe to take?

We ask `risk-svc` twice (spec §6.3): when a gift is made, before the payment provider hears of it; and at each `confirm`, when the card or phone is known but no money has moved. Its answer can let the gift go on, have the donor's bank check the card's owner (3-D Secure whatever the amount), or end the gift as `not_accepted`.

- **It gets keyed hashes** of the donor's network, email, and card or phone, made with `DONATION_SEALING_KEY`. PayPal gives no id for a card, so ours is its first six digits, last four and expiry (D21). Hashes are deleted here once there is an answer.
- **From about 1,000 dollars a gift needs the donor's name**, for the sanctions list (`src/limits.ts`). The name goes to `risk-svc` and is stored nowhere.
- **If `risk-svc` does not answer**, a smaller gift goes ahead and is asked about later; a large one waits (§5.7). A late "block" does not undo a payment: a risk analyst sees it, and finance can refund it.
- **Declined payments are announced** as `donation.payment_declined`, so that card testing shows.
- Monthly charges of a saved card are not asked about again.

`RISK_SVC_URL` says where it is (`http://127.0.0.1:4003`).

## Giving a gift back

ADR-0007 has the reasons and the table of who may have what back. What happens:

1. The gift becomes `refund_pending`, and we ask the ledger to **hold** the money. It takes the gift back from its programme, if no payout has used it.
2. Only then do we ask PayPal. If either does not answer, we ask again with the same id, so it goes back once.
3. `donation.refunded` books it. If PayPal refuses, the gift is `succeeded` again and `donation.refund_failed` tells the ledger to free the money.

M-Pesa takes a gift back by its receipt, and tells only by callback how that went. It never does it twice, so we ask again until a callback says that the money is back. Any other "no" may be about the repeated request alone: the money stays held, and an error is logged. Only "no such payment" and "cannot be reversed" end it. A gift whose receipt we never got, or with no `DARAJA_INITIATOR_...` or `PUBLIC_CALLBACK_BASE_URL` in `.env`, cannot be refunded from here; the donor's request then goes to finance.

If beneficiaries have the money, the donor's request waits for finance as a refund request, and the donor can say where it may help instead. Finance can still refund the gift with `{ "reason": "…", "override_disbursed": true, "coverage_source": "general_reserve" }`.

Donors can take back a gift that no programme has yet for 48 hours; `REFUND_WINDOW_HOURS` changes that. `LEDGER_SVC_URL` says where the ledger is (`http://127.0.0.1:4002`).

## Rules that keep it right

- **PayPal's webhook is a hint.** After its signature is checked, we ask PayPal what is true and apply that, under a lock (`sync` in `src/donations.ts`). Late, repeated, out-of-order and missing webhooks all end the same way.
- **No answer is not a no.** The gift stays `processing` and we ask again. Trying again with a card cannot charge twice: PayPal takes the money for an order once, and refuses a second payment for the same gift.
- **3-D Secure cannot be skipped.** PayPal takes the money even while its question to the donor is open, so `confirm` checks first.
- **Money is announced once**, through the outbox: `donation.succeeded` (with PayPal's fee), `donation.refunded`, `donation.disputed`, `donation.dispute_closed`. The ledger books from these.
- **A dispute takes the gift out of the books at once**, won or not; winning brings it back. A refund that settles a dispute takes nothing a second time.
- **Anything that does not add up stops and logs an error**: another amount than agreed, or a payment for a gift we had canceled.

## Monthly gifts

The first payment saves the card at PayPal; we keep its token. The card is then charged on the same day each month, or the month's last day. A failed month is tried three times, three days apart, then the gift lapses. Months missed because nothing was running are not charged afterwards. The database refuses two payments for one month. When a gift ends, the card is deleted at PayPal.
