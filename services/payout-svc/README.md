# payout-svc

Pays beneficiaries (spec §8). So far: payout batches, their approval and their money. Sending it comes with PLAN 2.5. Runs on port 4004, with its own database and role, `payout_svc` (ADR-0001).

```sh
npm run dev -w @uplifta/payout-svc   # needs `npm run infra:up`
npm test -- --project payout-svc     # needs Docker
```

| Path                                     | Who                                                                      | What                                               |
| ---------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------- |
| `POST /batches`                          | `finance_maker`                                                          | makes a batch of a programme cycle                 |
| `GET /batches`, `/:id`, `/:id/transfers` | finance, `programme_manager`, `risk_analyst`, `auditor`, where they work | batches, and who is in them, without their numbers |
| `POST /batches/:id/approve`              | `finance_approver`                                                       | one yes, to the `version` they looked at           |
| `POST /batches/:id/cancel`               | finance                                                                  | gives it up, with a reason                         |
| `POST /batches/:id/fund`                 | finance                                                                  | asks the ledger again after it said no             |
| `/health`, `/ready`, `/metrics`          | anyone inside                                                            |                                                    |

Through the gateway they are under `/api/payout-batches`.

## A batch's way

```
draft ─▶ risk_screened ─▶ approved ─▶ funded ─▶ (2.5) dispatching ─▶ completed | partially_failed
  └────────────┴──────────────┴─▶ cancelled
```

1. **draft.** The service copies whom the cycle pays from `registry-svc`, page by page, as tokens. Whoever is in another batch of this cycle is left out (`skipped`): the database allows one payment per beneficiary and cycle. Then `risk-svc` looks at everyone. While it does not answer, the batch stays a draft. Whom it names is `held`, with the rule, and can be in a later batch.
2. **risk_screened.** The batch is added up and never changes again. Its exchange rate was locked when it was made. It waits for people.
3. **approved.** One approver is enough up to `PAYOUT_SECOND_APPROVER_ABOVE_USD` (600 dollars if it is empty), two above.
4. **funded.** The ledger has moved the batch's dollars from the programme's fund to its reserve.

A batch can be `cancelled` until it is funded (D26). Otherwise one made by mistake would keep its beneficiaries from being paid in another.

## Rules worth knowing

- **Who approves** is never who made it, whatever roles they have, and never an admin. Approving twice counts once. The database checks all but the admin rule too: an approval by the maker, an approved batch with too few approvals, a skipped step or a changed amount cannot be stored.
- **Too little in the fund:** the batch stays `approved` with `funding_problem: insufficient_funds`. It does not take gifts that arrive weeks later by itself. Somebody asks again, or cancels.
- **No answer from the ledger** is not a no. The batch cannot be cancelled then, and the same question is asked until the answer is clear. The batch's id makes that harmless.
- **For 2.5:** a transfer keeps the number and the state of its beneficiary from when the batch was made. Before sending, ask the registry whether both still hold.

The code: `src/batches.ts` what people do, `src/steps.ts` what happens by itself, `src/rounds.ts` when, `src/peers.ts` the calls to other services.
