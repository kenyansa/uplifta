# Demo script

Follows one gift from a donor in Britain to families in Siaya, Kenya, and on the way every part of the platform (spec §15). By itself it takes about six minutes, by hand about fifteen. No real money moves, and everybody in it is made up.

## Before

Once: the PayPal and Daraja keys in `.env` ([sandboxes.md](sandboxes.md)), and `npx playwright install chromium` for the recording.

```sh
npm run infra:up
npm run dev                # in another terminal
npm run seed:demo          # in a third, once the services are up
```

All payouts are simulated this way. To send the M-Pesa ones to **Safaricom's sandbox**, start `npm run tunnel` first and leave it running, because Safaricom answers by callback only. Then set `PAYOUT_SANDBOXES=mpesa-ke` for `npm run dev` and for `npm run demo`. Stop the tunnel afterwards: while it runs, anybody with its address can reach the gateway.

## By itself, with a recording

```sh
npm run demo                      # everything
npm run demo -- field people      # only these chapters
npm run demo:tamper               # changes a row in a copy of the audit trail, and finds it
```

It does the steps below in a browser, with captions, and waits for what each should lead to: if it ends without an error, the demo works. The recording is in `.data/demo/`, which git ignores. If it stops, `stopped-here.png` there shows where. The chapters are `gift`, `field`, `people`, `fraud`, `batch`, `recon`, `insights` and `audit`.

For a recording worth showing, build the apps and serve those instead of the development ones. They load faster, and the field app then opens without a network:

```sh
npx turbo run dev --concurrency=30 --filter='./services/*'   # in place of npm run dev
npm run build                                                # then, in each app of apps/:
npx vite preview
```

Each run leaves something behind:

- **A payment cycle of its own**, because nobody is paid twice in one cycle. A batch for 30 takes about $691 from the programme's fund, of which the £50 is about $64. If the fund holds too little, £390 of the gifts for Kenya goes there first, given by another donor if none is waiting, before the recording starts.
- **A household and an enrollment**, which is then rejected as a duplicate, and one person of the census who is verified. After about 80 runs everybody is, and that part is left out.
- **A revoked phone.** An officer has three at most, so the demo hands its own back.

`risk-svc` takes ten gifts a day from one card, and to it another expiry date is another card. So each donor in `npm run demo` has an expiry of their own. By hand, use another one if a gift is not accepted.

## By hand

Staff sign in at <http://localhost:5172> with `DEMO_USER_PASSWORD` from `.env` and the code from `npm run -s token -- code`. A code works once.

| #   | Who                                           | What                                                                                                                                                                        | What to point out                                                                                                                                                                                                                             |
| --- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `admin`, API                                  | `PUT /api/rail-simulator/settings/airtel-ke` with `lost_answers` and `lost_callbacks` at 100                                                                                | From now on Airtel takes payments but never says so                                                                                                                                                                                           |
| 2   | `programme-manager`, API                      | `POST /api/programmes/:id/cycles`, KES 3,000 each                                                                                                                           | No page for this yet                                                                                                                                                                                                                          |
| 3   | A donor, <http://localhost:5171>              | Gives £50 where it is needed most, with PayPal's test card `4005 5192 0000 0004`, any later expiry, any code                                                                | The card fields are PayPal's. The receipt is in Mailpit, <http://localhost:18025>                                                                                                                                                             |
| 4   | `finance-maker`, API                          | `POST /api/ledger/allocations`, £50 to Siaya, with a reason                                                                                                                 | No page for this yet                                                                                                                                                                                                                          |
| 5   | `field-officer`, <http://localhost:5173>      | Signs in, chooses a PIN, then turns the network off (the browser's developer tools). Counts a household and enrolls it with the ID card of somebody who is enrolled already | Consent before any question. Everything on the phone is encrypted, and ten wrong PINs wipe it                                                                                                                                                 |
| 6   | `field-officer`                               | Network on, Sync status, Sync now                                                                                                                                           | What was cut off carries on where it was                                                                                                                                                                                                      |
| 7   | `verifier`                                    | Registry, looks the ID number up, opens the new record: Possible duplicates, Compare. Then Reject, with a reason                                                            | It was found by itself. No name is shown until somebody asks with a reason                                                                                                                                                                    |
| 8   | `verifier`                                    | Opens somebody else who is enrolled, reveals the name, types the number on the ID card, Verify                                                                              | Whoever enrolled somebody can never verify them                                                                                                                                                                                               |
| 9   | `risk-analyst`                                | Verify, Fraud cases, the case about an officer                                                                                                                              | Five families with one phone and one place, enrolled at night. The seed told nobody                                                                                                                                                           |
| 10  | `finance-maker`                               | Pay, New batch, the new cycle, Prepare batch                                                                                                                                | 30 people, KES 90,000, or fewer if somebody is on hold. There is no button to approve one's own batch, and the API refuses it too                                                                                                             |
| 11  | `finance-approver`, then `finance-approver-2` | Approve batch                                                                                                                                                               | Two, because it is above $600                                                                                                                                                                                                                 |
| 12  | `finance-approver-2`                          | Watches the batch, then opens an Airtel payment                                                                                                                             | "Outcome unknown, asking", then one attempt, asked about, paid once. A time-out is never a failure (§8.3)                                                                                                                                     |
| 13  | `finance-maker`                               | Pay, Reconciliation, Match a day again: Airtel Money Kenya, an earlier day with payments                                                                                    | Statement, payments and ledger agree. Payments made before reconciliation was built (up to 21 December) do not: each is a case, because nobody ever told it what the ledger booked. A day can be matched only once it is over, so not today's |
| 14  | `programme-manager`, then anybody             | Insights, Programmes; then <http://localhost:5171/impact>                                                                                                                   | The money comes from the ledger's own lines. Figures about fewer than ten families are hidden                                                                                                                                                 |
| 15  | `auditor`                                     | Audit trail of the batch, Check the chain                                                                                                                                   | Who did what, and that no row was touched                                                                                                                                                                                                     |
| 16  | You, in a terminal                            | `npm run demo:tamper`                                                                                                                                                       | An approval is changed by somebody with every right in the database, and the check names the row. It is done to a copy: a chain broken for a demo would stay broken                                                                           |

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
