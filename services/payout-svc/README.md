# payout-svc

Pays beneficiaries (spec §8). Batches, their approval and their money, sending it over each rail, and booking in the ledger what became of it. Runs on port 4004, with its own database and role, `payout_svc` (ADR-0001).

```sh
npm run dev -w @uplifta/payout-svc   # needs `npm run infra:up`, and registry-, vault-, ledger-, risk-svc and rail-simulator
npm test -- --project payout-svc     # needs Docker
npm run test:chaos                   # when everything breaks (below); needs Docker and up to 40 minutes
```

| Path                                     | Who                                                                      | What                                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `POST /batches`                          | `finance_maker`                                                          | makes a batch of a programme cycle                                                       |
| `GET /batches`, `/:id`, `/:id/transfers` | finance, `programme_manager`, `risk_analyst`, `auditor`, where they work | batches, and who is in them, without their numbers; `/:id` counts its payments by status |
| `POST /batches/:id/approve`              | `finance_approver`                                                       | one yes, to the `version` they looked at                                                 |
| `POST /batches/:id/cancel`               | finance                                                                  | gives it up, with a reason                                                               |
| `POST /batches/:id/fund`                 | finance                                                                  | asks the ledger again after it said no                                                   |
| `GET /reviews`, `GET /transfers/:id`     | who may read batches                                                     | payments that wait for a person; one payment with every attempt                          |
| `POST /transfers/:id/resolutions`        | finance, never with `admin`                                              | says what became of a payment in review: `paid`, `pay_again` or `not_paid`               |
| `POST /resolutions/:id/approve`          | `finance_approver`, not who proposed it                                  | and so it is done                                                                        |
| `POST /resolutions/:id/reject`           | finance                                                                  | or not                                                                                   |
| `GET /stops`                             | those below, `auditor`                                                   | the kill switches that are on                                                            |
| `POST /stops`                            | finance, `programme_manager`, `risk_analyst`, `admin`, where they work   | stops new payments of a programme, country or rail                                       |
| `POST /stops/:id/lift`                   | `finance_approver`, never with `admin`                                   | lets them go on                                                                          |
| `POST /account-names`                    | `registry-svc`                                                           | whose phone or account a number is, where the rail can tell                              |
| `/rail-callbacks/...`                    | the rails; the address holds a secret                                    | how a payment ended                                                                      |
| `GET /statements/:rail/:day`             | `recon-svc`                                                              | a day of what the rail said it paid, in its statement's format (D39)                     |
| `/health`, `/ready`, `/metrics`          | anyone inside                                                            |                                                                                          |

Through the gateway they are under `/api/payout-batches`, `/api/payout-stops`, `/api/payout-reviews`, `/api/payout-transfers` and `/api/payout-resolutions`.

## Simulated or real

Every rail is `rail-simulator`, unless `PAYOUT_SANDBOXES` names it. It can be `mpesa-ke`, for Safaricom's sandbox, `mtn-ug`, for MTN's, and `mpesa-tz`, for Vodacom's. Airtel's rails stay simulated until we have keys for its sandbox:

```sh
npm run tunnel                                            # and leave it running: Safaricom answers by callback only
PAYOUT_SANDBOXES=mpesa-ke npm run dev -w @uplifta/payout-svc

npm run mtn:user                                          # once; MTN needs no tunnel, because we ask it
PAYOUT_SANDBOXES=mtn-ug npm run dev -w @uplifta/payout-svc

PAYOUT_SANDBOXES=mpesa-tz npm run dev -w @uplifta/payout-svc  # Vodacom pays while we wait: no tunnel
```

Test numbers get the payments, whoever they are for (`docs/sandboxes.md`). Vodacom's sandbox cannot answer a status query, so there a payment whose answer was lost goes to a person.

Change the setting, or MTN's API user, only when no payment is under way on that rail. A rail shows a payment only to the account that sent it. Each attempt keeps that account, and no other is asked: its "not found" would have the payment sent again. So what was still open goes to a person after the window.

## A batch's way

```
draft ─▶ risk_screened ─▶ approved ─▶ funded ─▶ dispatching ─▶ completed | partially_failed
  └────────────┴──────────────┴─▶ cancelled
```

1. **draft.** The service copies whom the cycle pays from `registry-svc`, page by page, as tokens. Whoever is in another batch of this cycle is left out (`skipped`): the database allows one payment per beneficiary and cycle. Then `risk-svc` looks at everyone. While it does not answer, the batch stays a draft. Whom it names is `held`, with the rule, and can be in a later batch.
2. **risk_screened.** The batch is added up and never changes again. Its exchange rate was locked when it was made. It waits for people.
3. **approved.** One approver is enough up to `PAYOUT_SECOND_APPROVER_ABOVE_USD` (600 dollars if it is empty), two above.
4. **funded.** The ledger has moved the batch's dollars from the programme's fund to its reserve.

5. **dispatching.** Its payments are on their way.
6. **completed**, once the ledger has booked every payment, or **partially_failed** if any was given up (below).

A batch can be `cancelled` until it is funded (D26). Otherwise one made by mistake would keep its beneficiaries from being paid in another.

## Rules worth knowing

- **Who approves** is never who made it, whatever roles they have, and never an admin. Approving twice counts once. The database checks all but the admin rule too: an approval by the maker, an approved batch with too few approvals, a skipped step or a changed amount cannot be stored.
- **Too little in the fund:** the batch stays `approved` with `funding_problem: insufficient_funds`. It does not take gifts that arrive weeks later by itself. Somebody asks again, or cancels.
- **No answer from the ledger** is not a no. The batch cannot be cancelled then, and the same question is asked until the answer is clear. The batch's id makes that harmless.
- **`pay_on` is not enforced:** a funded batch is sent at once.

## A payment's way (§8.2)

```
pending ─▶ funds_reserved ─▶ risk_cleared ─▶ submitted ─▶ accepted_by_rail ─▶ confirmed | failed
                 ▲                               │  └─▶ unknown ─▶ the rail is asked
                 └──────── never left ───────────┘        anything odd ─▶ manual_review
```

1. **The dispatcher** looks twice a second. For each rail it claims payments with `SKIP LOCKED`, saves an attempt for each with the reference the rail will know it by, and sends RabbitMQ a command that holds only the attempt's id. At most 300 commands wait for a rail; the rest wait here.
2. **A worker** asks the registry whether this person is still to be paid at this number (if not: `failed`, `payee_changed`), reads the number from the vault, and waits for a free place and for the rail's pace, which all copies of the service share through Redis. Until here nothing has left, so whatever is down, the payment is put off for 2 seconds to 5 minutes: the time is saved with the attempt, and the dispatcher sends a new command once it is due (ADR-0017). Those put off count among the 300.
3. **One transaction** looks at the kill switches and moves the attempt from `queued` to `submitted`. Only who made that move may call the rail, so commands may come twice.
4. **The answer**, or a callback, ends it. No clear answer is `unknown`, never `failed`, and nobody sends it again.

- **An attempt has two ids:** `id` (UUID v7) for us and the ledger, `reference` (v4) for the rail, because MTN takes no other.
- **News comes twice and in any order.** What is certain stands. A rail that pays after a no, pays another amount, or gives one payment's id to two attempts makes it `manual_review`.
- **A crash** after sending leaves `submitted`; after two minutes it is `unknown`. A command that RabbitMQ lost is sent again after ten.
- **Kill switches** are read in the same transaction as step 3. What a rail already has goes on to its end. What was waiting is parked, and does not hold up others on the rail.
- **The dead-letter queues** (`payout.<rail>.dead`) get what nobody can do anything with. The payment is then `manual_review`: it certainly never left.
- **Places at a rail** count for each copy of the service, its pace for all together.

## When nobody knows (§8.3, ADR-0005)

1. **`unknown`**: no clear answer to the request, a crash just after it, or no callback in time (`callbackWithinS`, two minutes; ten seconds for a rail that sends none). The sweeper then has the rail asked, with the attempt's own reference. Kill switches do not stop this.
2. **The rail says paid or failed:** that is it. "Never heard of it" counts as failed only once the attempt is old enough. Anything else: it is asked again, after half a minute at first and a quarter of an hour at most.
3. **No clear word for `PAYOUT_REVIEW_AFTER_MINUTES`** (6 hours): `manual_review`.
4. **`failed`** for a reason that passes (too little float, a limit, expired, never received) or is not given: after two minutes the rail is asked once more, and only if it says no again, and not for a reason that stays, a new attempt is made, with a new reference. At most three attempts. Any other reason goes to a person at once, so that nobody is left unpaid without somebody knowing.
5. **A person** looks at the rail's portal and proposes what happened; another one approves. Then the payment is `confirmed`, gets a new attempt, or is `failed` for good. If the rail ever gave the payment an id, it cannot be paid again.

The database refuses a new attempt while an older one may still pay or has an id from the rail, and any way out of a review without two people.

## Booking (PLAN 2.9)

Once a second, `src/booking.ts` has the ledger book what is certain:

- **`confirmed` → `booked`:** the dollars leave the batch's reserve, and the rail's float goes down by what the beneficiary got. Only the attempt that the rail gave an id is booked, also when people resolved the payment as `paid`.
- **`failed` → `reserve_released`:** the money goes back to the programme. Only for a payment that two people agreed was not paid and will not be (D27). Any other failed payment keeps its reservation, because it may be tried again.

Things to know:

- **Once:** the attempt's id is the ledger's key, and settling and releasing share it. After a lost answer the same question is asked again.
- **Together:** payments of one batch and rail that arrived are booked up to 100 at a time, because they all change the same two balances. Each still has its own entry. If the ledger refuses a group, nothing of it is booked, and each payment in it is asked about by itself.
- **The ledger says no**, mostly because a rail's float is too low in the books: the payment stays `confirmed` with a `booking_problem`, is tried again every minute, and the log has one error for each rail. The beneficiary has the money either way. Locally, `npm run seed:demo` fills the floats.
- **A rail says "paid" after the release:** nothing is changed by itself. It is logged as an error; reconciliation (PLAN 4.1) has to find and book it.
- **Rail fees** are not booked yet: the statements read since PLAN 4.1 carry none.
- **Statements of sandboxes** (D39): each time a rail says it paid, in a callback or an answer, `rail_reports` keeps our reference, the rail's id, the amount and the time, once per payment, never a name. `GET /statements/:rail/:day` writes a day of them as that rail writes its statements, for recon-svc.
- The database refuses a booking without the rail's id, a release without two people, and the end of a batch with open payments.

## When everything breaks

`npm run test:chaos` (`chaos/`) runs the seven services that pay somebody as processes of their own, with real Postgres, Kafka, RabbitMQ, Redis and Vault. All eleven rails misbehave in every way that `rail-simulator` knows. Six batches of 200 people are each struck while they are under way:

- nothing more than the rails;
- `payout-svc` is killed three times while rails have its payments;
- `ledger-svc` is killed twice while it books, and stays away for ten seconds;
- Kafka freezes, and `payout-svc` and `ledger-svc`, with their outbox relays, are killed while they wait for it;
- `payout-svc` is killed with commands in hand, and then RabbitMQ goes down;
- registry, vault, audit trail and the rails themselves are killed in turn.

Then: nobody is paid twice, counted in the rails' own books; everybody is paid or waits for a person; the ledger has one entry for each payment, and balances; the audit chain is whole and has every event once; no rail got more than its pace; no log has anybody's number. No waiting time is shortened, so it takes from a quarter of an hour to forty minutes.

`npm run test:chaos:large` pays one batch of 100,000 (§8.1, EGR-7); `CHAOS_TRANSFERS=3000` makes it smaller. Neither is part of `npm test` or of CI.

## Speed

One rail, 1000 payments, with the simulator, Postgres and RabbitMQ all on the 4-core development machine: about 30 a second, all confirmed, none twice. The target is 50 (§13). All four cores were busy, and a second copy made it no faster, so it has to be measured again on a bigger machine.

A batch of 3000 over three rails, with every service on that machine: 10.8 a second from the first payment to the last. Booking keeps up with sending, because payments are booked together; one at a time it managed 18 a second at best, and 2.3 on a busy machine. The audit trail follows more slowly, at about 50 events a second with nine for each payment.

No batch of 100,000 has been paid to the end yet. That is left for a bigger machine (PLAN 5.2).

The code: `src/batches.ts` what people do, `src/steps.ts` what happens to a batch by itself, `src/dispatch.ts` dispatcher and worker, `src/transfers.ts` the saga and news from rails, `src/commands.ts` RabbitMQ, `src/pace.ts` Redis, `src/stops.ts` kill switches, `src/reviews.ts` payments that need a person, `src/booking.ts` the ledger's part, `src/peers.ts` the calls to other services.
