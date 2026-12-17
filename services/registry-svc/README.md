# registry-svc

Keeps programmes, their payment cycles and their beneficiaries (spec §9). Runs on port 4005, with its own database and role, `registry_svc` (ADR-0001).

```sh
npm run dev -w @uplifta/registry-svc   # needs `npm run infra:up`
npm test -- --project registry-svc     # needs Docker
npm run seed:demo                      # the demo's programmes, people and rail floats; needs `npm run dev`
```

| Path                                     | Who                                                   | What                                                                          |
| ---------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| `POST /programmes`                       | `programme_manager` of its country and all programmes | makes a programme and opens its ledger accounts                               |
| `GET /programmes`, `/:id`                | staff, where they work; `payout-svc`                  | one or all, with how many beneficiaries in each state                         |
| `POST /programmes/:id/cycles`            | `programme_manager`                                   | a round of payments: an amount each, and a day                                |
| `GET /programmes/:id/cycles`             | staff; `payout-svc`                                   | its cycles                                                                    |
| `GET /cycles/:id`                        | staff; `payout-svc`                                   | how many it would pay now, and how much in all                                |
| `GET /cycles/:id/payees`                 | `payout-svc`                                          | whom, on which rail, by token; in pages                                       |
| `GET /cycles/:id/payees/:beneficiary_id` | `payout-svc`                                          | one of them, or null if they are not to be paid now; asked just before paying |
| `GET /beneficiaries/:id/contact`         | `notify-svc`                                          | their language, and their phone's token or null; for a message to them        |
| `/health`, `/ready`, `/metrics`          | anyone inside                                         |                                                                               |

All but the payees and contacts can be reached through the gateway, under `/api`.

## How it behaves

- **No personal data.** Names, birth dates, ID and phone numbers are in `vault-svc`; here are only its tokens. The database's own checks let nothing else in.
- **There is no way to add a beneficiary or a payout number yet.** Who is approved decides who is paid, so that waits for enrollment, verification by someone else, and the independent agent (PLAN 3.1, 3.2). Only the seed makes approved beneficiaries. It writes to the database directly, is not part of the service's build, and refuses to run in production.
- **A cycle pays** those who are `approved` or `active` and have a payout number in use, at the moment it is asked. `payout-svc` keeps its own copy in the batch. Whoever is approved later can be in another batch of the same cycle.
- **Amounts** are in whole units of the country's own money.
- **Ids come from the caller**, so a repeat makes nothing twice: 201 the first time, then 200; another programme or cycle under the same id is a 409.
- **The ledger may be down** when a programme is made. It is `ready: false` until its accounts are open, which is tried every few seconds.

The code: `src/programmes.ts` programmes and cycles, `src/beneficiaries.ts` whom a cycle pays, `src/vault.ts` and `src/ledger.ts` the calls to other services, `seed/` the demo's data.
