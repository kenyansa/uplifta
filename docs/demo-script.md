# Demo script, v0

Follows one gift from a donor in Britain to families in Siaya, Kenya (spec §15). By itself it takes about three minutes, by hand about ten. No real money moves, and everybody in it is made up.

This version covers what Phases 1 and 2 built. The field app, duplicates, Insights, reconciliation and the tampered row come with later phases.

## Before

Once: the PayPal and Daraja keys in `.env` ([sandboxes.md](sandboxes.md)), and `npx playwright install chromium` for the recording.

```sh
npm run infra:up
npm run tunnel                               # leave it running; Safaricom answers by callback only
PAYOUT_SANDBOXES=mpesa-ke npm run dev        # in another terminal, after the tunnel has its address
npm run seed:demo                            # in a third, once the services are up
```

Stop the tunnel afterwards: while it runs, anybody with its address can reach the gateway.

## By itself, with a recording

```sh
npm run demo
```

It does all of the steps below in a browser, with captions, and waits for what each should lead to: if it ends without an error, the demo works. The recording is in `.data/demo/`, which git ignores.

It adds a payment cycle of its own each time, because nobody is paid twice in one cycle. A batch takes about $691 from the programme's fund, of which the £50 is about $64. If the fund holds too little, other donors give £390 each first, before the recording starts.

`risk-svc` takes ten gifts a day from one card, and to it another expiry date is another card. So each donor in `npm run demo` has an expiry of their own. By hand, use another one if a gift is not accepted.

## By hand

Staff sign in at <http://localhost:5172> with `DEMO_USER_PASSWORD` from `.env` and the code from `npm run -s token -- code`. A code works once.

| #   | Who                                           | What                                                                                                         | What to point out                                                                                                      |
| --- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| 1   | `admin`, API                                  | `PUT /api/rail-simulator/settings/airtel-ke` with `lost_answers` and `lost_callbacks` at 100                 | From now on Airtel takes payments but never says so                                                                    |
| 2   | `programme-manager`, API                      | `POST /api/programmes/:id/cycles`, KES 3,000 each                                                            | No page for this yet                                                                                                   |
| 3   | A donor, <http://localhost:5171>              | Gives £50 where it is needed most, with PayPal's test card `4005 5192 0000 0004`, any later expiry, any code | The card fields are PayPal's. The receipt is in Mailpit, <http://localhost:18025>                                      |
| 4   | `finance-maker`, API                          | `POST /api/ledger/allocations`, £50 to Siaya, with a reason                                                  | No page for this yet                                                                                                   |
| 5   | `finance-maker`                               | Pay, New batch, the new cycle, Prepare batch                                                                 | 30 people, KES 90,000. There is no button to approve one's own batch, and the API refuses it too                       |
| 6   | `finance-approver`, then `finance-approver-2` | Approve batch                                                                                                | Two, because it is above $600                                                                                          |
| 7   | `finance-approver-2`                          | Watches the batch                                                                                            | 20 go to Safaricom's sandbox, 10 to the simulated Airtel. Payments whose answer was lost are "Outcome unknown, asking" |
| 8   | `finance-approver-2`                          | Opens an Airtel payment                                                                                      | One attempt, asked about, paid once. A time-out is never a failure (§8.3)                                              |
| 9   | `auditor`                                     | Audit trail of the batch, Check the chain                                                                    | Who did what, and that no row was touched                                                                              |

Afterwards, set both back to 0. `npm run demo` does that by itself.

## What the seed holds

`npm run seed:demo` can be run again: what is there stays, and what was cut short is finished.

| What                                                                          | Where to see it                                                              |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 30 approved people in Siaya and 20 in Malawi, whom a first batch pays         | Programmes                                                                   |
| 500 counted households, 93 of them enrolled and most waiting for a `verifier` | Registry, Verify                                                             |
| Three duplicates in Siaya and one in Malawi, and two families with one phone  | Verify, Duplicates                                                           |
| Five made-up families of one officer, `officer-siaya-4`                       | Verify, Fraud cases, as `risk-analyst`                                       |
| 16 gifts in eight currencies: for Siaya, for Malawi, and to be allocated      | Insights; the last as `finance-maker`, API `/api/ledger/allocations/waiting` |

The gifts never went to a gateway, so they cannot be refunded.
