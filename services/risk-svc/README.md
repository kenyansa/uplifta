# risk-svc

Decides whether a gift may go on (spec §6.3). `donation-svc` asks twice: when a gift is made, and after the donor has entered a card or phone but before any money is taken. The answer is `allow`, `verify` (only with the bank's own check, 3-D Secure) or `block`, with the rules that applied.

Runs on port 4003, with its own database and role, `risk_svc` (ADR-0001).

```sh
npm run dev -w @uplifta/risk-svc   # needs `npm run infra:up`
npm test -- --project risk-svc     # needs Docker
```

| Path                                    | Answers                                                                             |
| --------------------------------------- | ----------------------------------------------------------------------------------- |
| `POST /screenings`                      | for `donation-svc`: one decision per `screening_id`                                 |
| `POST /payout-screenings`               | for `payout-svc`: whom in a batch not to pay now, and why                           |
| `GET /decisions`                        | the latest decisions, for risk analysts and auditors                                |
| `GET /blocks`                           | networks that are blocked now                                                       |
| `POST /blocks/:id/lift`                 | a risk analyst ends a block, with a reason                                          |
| `GET /cases`, `GET /cases/:id`          | fraud cases, for risk analysts and auditors where they work                         |
| `POST /cases/:id/decisions`             | a risk analyst takes a case on, with a reason                                       |
| `GET /programmes/:id/thresholds`, `PUT` | from which score a case is opened, and a person is not paid                         |
| `GET /fraud-loss`                       | paid to fraud, of everything paid, by programme; the target is below half a percent |
| `/health`                               | the process is up (dependencies not checked)                                        |
| `/ready`                                | its dependencies are usable; 503 and the failing check when not                     |
| `/metrics`                              | Prometheus metrics                                                                  |

- `src/rules.ts`: the rules and their limits. Change how strict we are here.
- `src/sanctions.ts`: the mock list, and when a name is like one on it.
- `src/payouts.ts`: the same for payout batches.
- `src/signals.ts`: what points to fraud, and how much each thing counts.
- `src/cases.ts`: fraud cases, the thresholds and the fraud-loss rate.
- `src/screening.ts`: what is known about a try, the decision, and what became of the payment.

## Rules

| Rule                  | When                                                                                   | Answer                              |
| --------------------- | -------------------------------------------------------------------------------------- | ----------------------------------- |
| `card_testing`        | 5 small gifts (about 10 dollars) declined in an hour, on one network, email or gift    | block, and the network for 24 hours |
| `many_cards`          | the 8th different card in an hour that has not paid, on one network, email or gift     | block                               |
| `blocked_network`     | a card from a network blocked for testing cards                                        | block                               |
| `network_velocity`    | more than 60 gifts made, or 20 cards or 60 phones tried, in ten minutes                | block                               |
| `instrument_velocity` | more than 10 tries with one card or phone in an hour                                   | block                               |
| `email_velocity`      | more than 10 tries with one email address in an hour                                   | block                               |
| `sanctions_list`      | the name is like one on the mock list; `donation-svc` sends names for large gifts only | block                               |
| `disputed_card`       | a gift from this card is disputed, or was and we lost                                  | block                               |
| `unusual_amount`      | about 500 dollars or more by card, from a donor who has not signed in and paid before  | verify                              |

Tries that were blocked do not count, so waiting always helps. Phones of one carrier share addresses, so a blocked network does not stop M-Pesa gifts.

## Payout rules

| Rule             | When                                                                 |
| ---------------- | -------------------------------------------------------------------- |
| `number_changed` | the payout number replaced another less than 7 days ago (§5.4, §9.4) |
| `unusual_amount` | one person would get more than about 1,500 dollars                   |

Whoever a rule names is held back; the rest of the batch can be paid. If this service is down, no batch goes on (§5.7). Somebody in a fraud case (`fraud_case`), or with too many signals of their own, is held back too.

## Fraud signals and cases

`registry-svc` tells who enrolled whom and when the phone says it was done, whom else at exactly that point or in the same photo, and what was noticed about a payout number. It sends ids, never a place, a name, a photo or a number.

| About an officer, in 30 days | When                                                         | Counts |
| ---------------------------- | ------------------------------------------------------------ | ------ |
| `same_point`                 | 3 or more people at exactly one point                        | 60     |
| `same_photo`                 | one of their people has the same photo as somebody else      | 60     |
| `many_enrollments`           | more than 40 within 24 hours                                 | 40     |
| `shared_numbers`             | 3 or more people whose payout number is also somebody else's | 40     |
| `odd_hours`                  | 3 or more enrollments done between 21:00 and 05:00 there     | 30     |
| `one_agent`                  | 9 of 10 people or more, of at least 5, with one agent        | 30     |

| About a payee    | When                                                  | Counts |
| ---------------- | ----------------------------------------------------- | ------ |
| `sim_swapped`    | their phone got another SIM card less than 7 days ago | 60     |
| `low_name_score` | the rail's name is less than 85 like theirs           | 30     |
| `shared_number`  | somebody else is or was paid on their number          | 30     |
| `outside_area`   | enrolled outside the target area                      | 20     |

- **From 60 an officer gets a case; from 50 a payee is held back and gets one.** A risk analyst can set other thresholds for a programme.
- **A case** goes from `open` to `investigating`, and from there to `confirmed` and `closed`, or is cleared and `closed`. Confirming it needs the names of those who were fraud.
- **A live case stops pay only to those its signals point to,** such as the people at one point. The officer's other people are paid.
- **Whoever was found to be fraud is never paid again,** and what they were paid counts as lost (`risk_fraud_loss_ratio` in Prometheus).
- **Once cleared,** what was known by then does not open another case.
- **The SIM swap is a mock.** The simulator tells it when a number is registered, not again before each payment.
- **Odd hours go by the phone's clock**, set right by how far it was off when it sent the records, because records can arrive days later. An enrollment made without a phone is timed when it arrived.
- **The same photo** is found by the vault, which never shows it (ADR-0010). Whoever was photographed first is told too, so both are in the case. Another photo of the same face is not found.

## What it knows

Addresses, emails, cards and phones come as keyed hashes that `donation-svc` makes; this service cannot turn them back, and forgets them after 180 days. Names are looked up and not stored. Every decision is in the audit trail, also a yes, and goes out as `risk.decision_made`.

How payments end comes from `donation.events`. If this service is down, gifts below the large amount go ahead and are asked about later (`late`); large ones wait (§5.7).
