# registry-svc

Keeps programmes, their payment cycles and their beneficiaries (spec §9). Runs on port 4005, with its own database and role, `registry_svc` (ADR-0001).

```sh
npm run dev -w @uplifta/registry-svc   # needs `npm run infra:up`
npm test -- --project registry-svc     # needs Docker
npm run seed:demo                      # the demo's programmes, census, rail floats and gifts; needs `npm run dev`
```

| Path                                                          | Who                                                                              | What                                                                          |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `POST /programmes`                                            | `programme_manager` of its country and all programmes                            | makes a programme and opens its ledger accounts                               |
| `GET /programmes`, `/:id`                                     | staff, where they work; `payout-svc`                                             | one or all, with how many beneficiaries in each state                         |
| `POST /programmes/:id/cycles`                                 | `programme_manager`                                                              | a round of payments: an amount each, and a day                                |
| `GET /programmes/:id/cycles`                                  | staff; `payout-svc`                                                              | its cycles                                                                    |
| `POST /programmes/:id/areas`, `GET`                           | `programme_manager`; staff to read                                               | a target area, as H3 cells of resolution 5 to 9                               |
| `POST /programmes/:id/announce`                               | `programme_manager`                                                              | people hear of it: whoever is counted later needs a closer look               |
| `POST /programmes/:id/households`                             | `field_officer`                                                                  | the census: a household, and who would be paid for it                         |
| `POST /programmes/:id/enrollments`                            | `field_officer`                                                                  | enrolls somebody, and answers with their code for the agent                   |
| `GET /programmes/:id/beneficiaries`, `GET /beneficiaries/:id` | field, verifying, programme, risk and audit staff                                | states and reasons, no personal data                                          |
| `POST /beneficiaries/:id/decisions`                           | by decision, see `DECIDERS`                                                      | hold, release, reject, withdraw, approve, graduate                            |
| `GET /beneficiaries/:id/duplicates`                           | verifying, programme, risk and audit staff                                       | who may be the same person, why, and how alike                                |
| `GET /programmes/:id/rule-sets`, `POST`                       | field, verifying, programme, risk and audit staff; `programme_manager` to change | the eligibility rules, in versions                                            |
| `POST /programmes/:id/eligibility`                            | `programme_manager`                                                              | decides about those who are verified, a page at a time                        |
| `GET /beneficiaries/:id/eligibility`                          | field, verifying, programme, risk and audit staff                                | what was decided, with which rules, and why                                   |
| `PUT /programmes/:id/checks`                                  | `programme_manager`                                                              | how many in a hundred are called back, and how alike names have to be         |
| `GET /programmes/:id/verifications`                           | `verifier`                                                                       | whom they may verify now                                                      |
| `POST /beneficiaries/:id/verify`                              | `verifier`                                                                       | verifies somebody, or sets them aside with the reasons                        |
| `GET /programmes/:id/back-checks`                             | `verifier`, `risk_analyst`                                                       | whom they may call                                                            |
| `POST /back-checks/:id/results`                               | `verifier`, `risk_analyst`                                                       | what came of a call                                                           |
| `POST /agents`, `GET /agents`                                 | `admin`, `programme_manager`                                                     | proposes an independent agent                                                 |
| `POST /agents/:id/decisions`                                  | `risk_analyst`, never whoever proposed it                                        | approves or suspends an agent                                                 |
| `POST /payout-numbers`                                        | an approved agent, by signature                                                  | where somebody is paid                                                        |
| `POST /devices`, `GET /devices`                               | `field_officer`; programme, risk and admin staff to list                         | a phone of theirs and its public key; at most three in use                    |
| `POST /devices/:id/revoke`                                    | its officer; programme, risk and admin staff                                     | a lost phone: what it sends from then on is quarantined                       |
| `POST /sync/records`                                          | `field_officer`, from a phone of theirs                                          | signed records and corrections, in order; says what became of each            |
| `GET /sync/changes`                                           | `field_officer`, from a phone of theirs                                          | what changed since the phone's cursor: programmes, people, records            |
| `GET /sync/records/:revision_id`                              | `field_officer`, from a phone of theirs                                          | their own record, for another phone of theirs, until it is verified           |
| `POST /sync/files`, `PUT /sync/files/:id/parts/:n`            | `field_officer`, from a phone of theirs                                          | a photo or consent evidence, into the vault in parts; says which are missing  |
| `GET /programmes/:id/held`                                    | verifying, programme, risk and audit staff                                       | records held for a person: conflicts, late corrections, quarantined           |
| `POST /held/:id/decisions`                                    | see `HELD_DECIDERS`; never whoever sent it                                       | applies or discards one, with a reason                                        |
| `GET /cycles/:id`                                             | staff; `payout-svc`                                                              | how many it would pay now, and how much in all                                |
| `GET /cycles/:id/payees`                                      | `payout-svc`                                                                     | whom, on which rail, by token; in pages                                       |
| `GET /cycles/:id/payees/:beneficiary_id`                      | `payout-svc`                                                                     | one of them, or null if they are not to be paid now; asked just before paying |
| `GET /beneficiaries/:id/contact`                              | `notify-svc`                                                                     | their language, and their phone's token or null; for a message to them        |
| `POST /callers`                                               | `notify-svc`                                                                     | whose payout number calls, for the USSD menu; nothing is kept of the number   |
| `POST /grievances`                                            | `notify-svc`                                                                     | files a grievance once per session or message; may hold payouts (D42)         |
| `GET /grievances`, `/:id`                                     | `verifier`, `risk_analyst`; `integrity_officer`; `auditor`                       | grievances, by role: see "Grievances" below                                   |
| `POST /grievances/:id/take`, `/hold`, `/resolve`              | whoever may see it in full; hold and resolve by whoever took it                  | takes it, holds their payouts, or resolves it and lifts its hold              |
| `/health`, `/ready`, `/metrics`                               | anyone inside                                                                    |                                                                               |

All but the payees and contacts can be reached through the gateway, under `/api`.

## How it behaves

- **No personal data.** Names, birth dates, ID and phone numbers are in `vault-svc`; here are only its tokens. The database's own checks let nothing else in.
- **The lifecycle** (§9.1) is in `src/lifecycle.ts`, and `move` is the only way to change a state. Nobody skips a step. From `on_hold` or `flagged` people go back only to where they were.
- **Nobody is refused for being a surprise.** Whoever was not counted, was counted after the announcement or lives outside the target area is `flagged`, with the reasons, until a verifier or risk analyst releases them. A programme made from the `emergency` template does not need a census.
- **Consent comes first** (KYB-2). Nothing about a person is taken without it. We keep a hash of the signature or recording; the file itself comes with sync (PLAN 3.7).
- **Only an independent agent can register a payout number.** It signs each one with its own Ed25519 key, over `signedText` in `src/agents.ts`. We have only the public half, so nobody here can sign for it. Making an agent takes two people. A suspended agent does not come back with the same key.
- **A new number for somebody already checked** puts them `on_hold`, and `risk-svc` holds back payments to it for seven days more.
- **Whoever counted or enrolled somebody** cannot verify, release, approve or call them. Whoever verified them cannot approve or call them either.

## Grievances (§9.2 KYB-7, ADR-0013)

`notify-svc` files them from USSD and SMS (D40). The caller is whoever's payout number calls, found by the vault's blind index; a number that is nobody's, or more than one person's, files a grievance linked to nobody (D43). What they said is kept by the vault, as a `grievance` or, about staff, an `allegation`; here only its token. Each has a number, `G` and six letters or digits, which the caller is told.

- **"Not received", "paid to someone else" and "someone took my money" hold their payouts when filed**, if they are approved or active (D42). They go `on_hold` for the reason `grievance`, and payouts already stop for anyone on hold. Other kinds hold only when whoever took the grievance decides so.
- **Only resolving the grievance lifts its hold.** A general release is refused while one holds them (`grievance_open`). Once nothing else holds them, they are back where they were.
- **Who sees what:** verifiers and risk analysts see every grievance but those about staff; integrity officers only those about staff, and nobody else does, admins included (D41). Auditors see that grievances exist, their kind and state, and of nobody whom they concern. Events never name whom an allegation concerns.
- Whoever takes a grievance owns it: only they hold or resolve it.

## Sync with Uplifta Field (§9.3)

- **A phone is a key.** Field makes an ECDSA P-256 key pair on the phone and
  registers the public half; the private half never leaves it, and is kept
  under the officer's PIN. Every record is signed with it, over the phone's
  id, the record's number on that phone (`seq`), the revision's id, the
  record's id, the revision it was made from and the hash of exactly what
  was sent (`signedText` in `src/devices.ts`). One that is not signed by the
  phone, or reuses a number for something else, is refused, and the phone
  keeps it.
- **Nothing twice, nothing lost.** A revision is known by its id: sent again,
  it gets the same answer. A batch is taken in order; if the vault goes away
  in the middle, what was done stays done and the rest is answered `retry`,
  for the phone to send again. Each record goes through the same code as the
  census and enrollment routes.
- **Corrections name their revision** (D32). One made from the record as it
  stands is applied, until somebody verified the person; after that, or one
  made from an older revision (the same record changed on two phones), is
  held, and a person decides. Neither is lost: all revisions stay in
  `record_revisions`, and their content in the vault.
- **A revoked phone** is told so. What it still sends is quarantined, and only
  a risk analyst may let it in.
- **Down** is a feed that triggers fill (`sync_feed`), read in the order the
  transactions committed. A phone's cursor only goes as far as the oldest
  transaction still open, so a change that commits late is never passed by.
  It brings the officer's programmes and areas, the state of their people
  (and whether one is asked to be corrected), and of their records, held
  ones included.
- **Files** go to vault-svc in parts of 256 KiB (ADR-0010). Photos are
  compared there; when one was taken before for somebody else, risk-svc is
  told (`registry.photo_checked`).
- **The phone's clock** may be wrong. Each batch says what time the phone
  thinks it is, and the time a record was taken is set right by the
  difference. risk-svc judges odd hours by it.

## Verification (KYB-4)

1. **The payout number.** When an agent registers one, `payout-svc` asks the rail whose it is. Safaricom and Vodacom do not tell (`not_supported`). If the rail does not answer, nobody is verified until the agent has sent the same registration again.
2. **The ID card.** The verifier types its number, which has to be the one the enroller typed. The national ID register (simulated) then gives a name and a birth date.
3. **No name is read here.** `vault-svc` compares what the rail and the register say with what it holds, and answers with a score.
4. **Any doubt** puts them `on_hold` with the reasons. If somebody releases them, that doubt is settled and does not come up again.
5. **Back-checks.** A random share of those verified, and everybody who was set aside by a rule, is called by somebody independent. Until then they are neither released nor approved. An answer that does not fit flags them, and a second person has to call. A hold by staff needs no call.

| Template    | Census needed | Called back | Names at least |
| ----------- | ------------- | ----------- | -------------- |
| `standard`  | yes           | 10%         | 85             |
| `emergency` | no            | 5%          | 80             |

## Duplicates (KYB-5)

After each enrollment and each new payout number, `src/duplicates.ts` has `vault-svc` look who is here already, in any programme of the country. Here are only candidates and scores.

| Found                                                               | What happens | Reason                  |
| ------------------------------------------------------------------- | ------------ | ----------------------- |
| the same ID number                                                  | `flagged`    | `same_national_id`      |
| a similar name and birth date, 90 or more of 100                    | `flagged`    | `likely_duplicate`      |
| the same, 75 to 89                                                  | `on_hold`    | `possible_duplicate`    |
| more alike than can be looked at                                    | `on_hold`    | `too_many_alike`        |
| one or two others with the same payout number                       | `on_hold`    | `number_shared`         |
| three or more others with it                                        | `flagged`    | `number_shared_by_many` |
| an agent who registered numbers for more than 60 people in 24 hours | `flagged`    | `agent_unusually_busy`  |

- **A person decides.** Nobody is merged or rejected for a score. Only the newcomer is set aside; whoever was here first goes on being paid, and the pair shows for both.
- **The same check tells `risk-svc`** who enrolled them, whom else at exactly that point, and what was noticed about their number (§9.4). It sends ids and findings, never a place or a name.
- **No answer is not a no.** If `vault-svc` is down, the check is tried again every few seconds, and until it is done they are neither verified nor released (`duplicates_not_checked`).
- **Whoever was already past verification** when this came, and the 57 people whom the seed approves directly, were not looked at.

## Eligibility (KYB-6)

Rules are data (`src/eligibility.ts`). All of a programme's rules have to hold:

```json
[
  { "id": "in_census", "description": "Counted in the census", "fact": "in_census", "is": true },
  {
    "id": "large_household",
    "description": "Five or more live there",
    "fact": "household_members",
    "at_least": 5
  }
]
```

| Fact                          | Rule                  |
| ----------------------------- | --------------------- |
| `in_census`                   | `is`                  |
| `counted_before_announcement` | `is`                  |
| `in_target_area`              | `is`                  |
| `household_members`           | `at_least`, `at_most` |

- **A new programme** starts with its template's rules: `standard` with the first three, `emergency` with the target area alone, which means everybody if no area is drawn.
- **New rules are a new version.** The database refuses to change or delete an old one, or a decision. Whoever is eligible already stays so.
- **A decision** keeps the version, and of each rule whether it `passed` or `failed` and what was found. `accepted` is for a rule that does not hold, where a person had looked into that very doubt and released them (KYB-1).
- **Whoever does not fit** stays `verified`, and is decided about again the next time.
- **Being eligible is not being approved.** A programme manager still approves each person.

- **The seed's census goes through all this** (`seed/villages.ts`): 500 households, 93 of them enrolled by the service's own code. Ten were planted: somebody enrolled twice with one ID card, three written another way, two families with one phone, and five made up by one officer (`officer-siaya-4`) at one spot, at night, all on one phone. The seed marks none of them. The registry sets aside nine of the ten and `risk-svc` opens a case about the officer with all five; `test/villages.test.ts` proves that nobody else stands out.
- **Only the seed makes approved beneficiaries without all this.** It writes to the database directly, is not part of the service's build, and refuses to run in production.
- **A cycle pays** those who are `approved` or `active` and have a payout number in use, at the moment it is asked. `payout-svc` keeps its own copy in the batch. Whoever is approved later can be in another batch of the same cycle.
- **Amounts** are in whole units of the country's own money.
- **Ids come from the caller**, so a repeat makes nothing twice: 201 the first time, then 200; another programme or cycle under the same id is a 409.
- **The ledger may be down** when a programme is made. It is `ready: false` until its accounts are open, which is tried every few seconds.

The code: `src/programmes.ts` programmes and cycles, `src/places.ts` areas and census, `src/enrollment.ts` enrollment and decisions, `src/agents.ts` agents and payout numbers, `src/verification.ts` verification and back-checks, `src/duplicates.ts` who is here already, `src/eligibility.ts` the rules, `src/checks.ts` the ID register and the rails, `src/beneficiaries.ts` whom a cycle pays, `src/vault.ts` and `src/ledger.ts` the calls to other services, `seed/` the demo's data.
