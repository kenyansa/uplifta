# Threat model

What could go wrong at Uplifta on purpose, what stops it, and what is still open. Written for PLAN 5.5 on 2026-12-26, from the code as it is. It covers the local stack and the AWS demo profile, which was not applied yet. The checklist against OWASP ASVS is in [asvs.md](asvs.md).

This is a review by the project itself, not an independent audit or a penetration test.

## What is worth attacking

| Asset                                                | What its loss means                                                 |
| ---------------------------------------------------- | ------------------------------------------------------------------- |
| Payouts                                              | A family is not paid, is paid twice, or a fraudster is paid instead |
| Payout numbers                                       | Whoever can change one is paid for every cycle after it             |
| Beneficiaries' names, phones, IDs, places and photos | People in poverty can be found, robbed or pressed                   |
| Allegations against staff                            | Whoever complained can be found by the person they complained about |
| The ledger and the audit trail                       | Nobody can say any more where the money went                        |
| Donors' addresses and sessions                       | Fraud against donors; we never hold their cards                     |
| Signing keys, Vault's keys, sandbox credentials      | Whoever holds them can be a service, a user, or read the data       |

## Who might

- **A stranger on the internet**: tests stolen cards, guesses tokens, forges callbacks.
- **A field officer or agent**: invents families, or registers their own phone for others.
- **A member of finance or an admin**: pays a batch alone, or hides that they did.
- **A donor or beneficiary**: looks at what is somebody else's.
- **A thief with an officer's phone.**
- **One of our own services, taken over**: tries to reach what the others hold.

## Trust boundaries

```mermaid
flowchart LR
  net([Internet]) -->|1: tokens, limits, listed routes| gw[api-gateway]
  prov([PayPal, Safaricom, Africa's Talking]) -->|2: signature or secret address| gw
  agent([Independent agents]) -->|3: Ed25519 signature| gw
  gw -->|4: signed context, one minute, one service| svc[Services]
  svc -->|5: service token, field by field| vault[vault-svc]
  vault --> hv[(Vault: master keys)]
  svc -->|6: outbox| kafka{{Kafka and RabbitMQ}}
  svc -->|7: own database and role| pg[(Postgres)]
  phone([Officer's phone]) -->|8: device signature| gw
```

What holds at every service, so that it is not repeated below:

- **Spoofing:** a user's token is good only at the gateway. Services take a context signed by the gateway, or another service's own token, each for one service and one minute (ADR-0006). Staff need a second factor, which the gateway checks again.
- **Tampering:** strict Zod schemas on every route, parameterised SQL, versions on what people edit, one database and role per service.
- **Repudiation:** every change is audited in the transaction that makes it, by who did it.
- **Information disclosure:** a route that does not declare its answer or who may call it cannot be registered. Errors say a code and a trace id. Logs and spans are scrubbed.
- **Denial of service:** limits per address and per person at the gateway, time-outs on every call, bodies of limited size.
- **Elevation of privilege:** roles are listed route by route, none includes another, and country and programme are checked as well.

## By service (STRIDE)

Only what is particular to each. S, T, R, I, D and E name the kind of threat.

### `api-gateway`

| Threat                                                           | What stops it                                                                                                                |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| S: a caller sends an internal token, or names itself in a header | Only users' tokens are accepted, and headers are passed on by name                                                           |
| T: a path that reaches an internal endpoint                      | Only listed routes exist; parameters are encoded, and `..` is refused                                                        |
| I: stored answers hold personal data                             | They are sealed with the caller's own key, which is not kept; reveals are not stored at all (ADR-0011)                       |
| D: guessing tokens, or a made-up `X-Forwarded-For`               | The limit comes before the token is looked at; only named proxies are believed. While Redis is down there are no limits (S6) |
| E: another site uses a donor's cookie (CSRF)                     | The cookie goes to the sign-in routes only, is `SameSite=Strict`, and the origin must be ours. All else needs a bearer token |

### `signin-svc`

| Threat                                | What stops it                                                                    |
| ------------------------------------- | -------------------------------------------------------------------------------- |
| S: a link is guessed, or used again   | 256 random bits, kept as a hash, good once and for 15 minutes                    |
| S: a session cookie is copied         | Its secret changes at each renewal; an old one that comes back ends the session  |
| I: does this address have an account? | The answer is always the same                                                    |
| D: filling a stranger's mailbox       | Five links an hour to an address, and a tighter limit per network                |
| E: signing in as staff                | The gateway makes everybody whom this key signs a donor, whatever the token says |

### `donation-svc`

| Threat                                      | What stops it                                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| S: a forged "it was paid"                   | PayPal verifies its signature. Daraja's address holds a secret for one gift. Either way the gateway is asked |
| T: another amount than was asked for        | The amount that the gateway confirms is compared with the gift's                                             |
| I: card numbers, phones and addresses       | The card goes from the browser to PayPal. A phone is not stored, an email address is sealed                  |
| D: testing stolen cards                     | `risk-svc` before any money is taken                                                                         |
| E: paying a gift back twice, or by an admin | The ledger holds the money first (ADR-0007); admins are refused (S1)                                         |

### `ledger-svc`

| Threat                           | What stops it                                                                                                       |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| S: a forged event books a gift   | Only `donation-svc` may write gifts, signed in with its own password (ADR-0016). Reconciliation shows it afterwards |
| T: changing or deleting an entry | The service's database role cannot. Postgres checks at commit that debits equal credits                             |
| R: an entry without a reason     | One entry for each source and kind, with its source                                                                 |
| E: spending what is not there    | Reservations under lock, and a balance that cannot go below zero                                                    |

### `risk-svc`

| Threat                                  | What stops it                                         |
| --------------------------------------- | ----------------------------------------------------- |
| T: making it silent, so that all passes | Payouts fail closed: without an answer nobody is paid |
| R: who lifted a block, and why?         | Every decision is audited, a yes as much as a no      |
| I: donors' networks and addresses       | It gets keyed hashes, and forgets them after 180 days |

### `payout-svc`

| Threat                                        | What stops it                                                                                                   |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| S: a forged callback says "paid", or "failed" | A secret for each payment in the address; only the rail gets it                                                 |
| T: a forged or repeated RabbitMQ command      | It holds an attempt's id and nothing else. Amount and payee come from the database, and an attempt is sent once |
| R: "I did not approve that"                   | Each approval is a row and an audit event                                                                       |
| I: phone numbers                              | Read from the vault at dispatch, and kept, queued and logged nowhere                                            |
| D: a slow rail                                | A queue and pace for each rail                                                                                  |
| E: one person pays alone                      | See [separation of duties](#separation-of-duties)                                                               |

### `registry-svc`

| Threat                                    | What stops it                                                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| S: a stolen or copied phone sends records | Each record is signed by its phone; a revoked phone's records are held for a person                                |
| T: a payout number is changed             | Only by an approved agent's signature. A new number stops payments until it is looked at, and then waits some days |
| R: an officer denies a record             | It carries the officer, the phone and its signature                                                                |
| I: searching for a person                 | By a whole ID or phone only, never by name                                                                         |
| E: an officer invents families            | Someone else verifies, a share are called by a third person, duplicates are looked for, and signals open cases     |

### `vault-svc`

| Threat                                      | What stops it                                                                                                    |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| T: moving a value to another person's token | Each ciphertext is bound to its token                                                                            |
| R: who looked at this person?               | Every read and every refused one is audited, before the value is given; if it cannot be audited, it is not given |
| I: a stolen database                        | A key for each value, wrapped by a key that never leaves Vault                                                   |
| I: trying out names or numbers              | Comparisons are for the registry alone, give a score only, and are limited in number                             |
| E: a service reads more than it needs       | A list for each field: payouts see the phone or account, messages the phone, nobody else any                     |

### `recon-svc`

| Threat                           | What stops it                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- |
| T: a statement that hides a loss | Three sides are compared: the statement, our payments and the ledger                                    |
| E: "adjusting" money away        | One person proposes, another approves, no admin does; both are in the database and the audit trail (S1) |

### `audit-svc`

| Threat                                         | What stops it                                                                                                      |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| T: a row is changed, removed or put in between | Each row's hash covers the one before. The verifier names the first broken row                                     |
| T: the whole chain is written anew             | The daily anchor shows it. On AWS it is in S3 with Object Lock; locally whoever owns the machine can change it     |
| S: a forged audit event                        | Only services that audit may write there, each signed in (ADR-0016). One of them could still name another: **S13** |

### `notify-svc`

| Threat                                      | What stops it                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------- |
| S: a caller pretends to have another number | The number comes from Africa's Talking, at an address with a secret in it |
| I: the menu tells a stranger about somebody | An unknown number, or one that two people share, is told nothing          |
| T: a link in our email leads elsewhere      | Only links to our own website are sent                                    |

### `insights-svc`

| Threat                                        | What stops it                                                         |
| --------------------------------------------- | --------------------------------------------------------------------- |
| I: working out one family from public figures | Groups under 10 are hidden, and so is what would give them away (D46) |
| I: a donor learns who received their gift     | They see programmes, never beneficiaries                              |

### `rail-simulator`

| Threat                     | What stops it                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------ |
| E: used in place of a rail | It is a demo's stand-in. Its settings are for admins, its rail endpoints are not on the gateway's list |

### Officers' phones (`field-app`)

| Threat                         | What stops it                                                                                                                |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| I: the phone is stolen         | All is encrypted with a key that the PIN opens, slowed by 600,000 rounds, and wiped after 10 wrong PINs                      |
| I: somebody copies its storage | They can then try PINs without that limit: six digits do not last. Revoke a lost phone at once, and use the phone's own lock |

## Separation of duties

Each rule of §5.4, and the test that proves it. All were read for this review. `scripts/security.test.ts` checks that they still exist.

| Rule                                                  | Also in the database | Test                                                                                                                                  |
| ----------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Whoever enrolls somebody does not verify them         | —                    | `services/registry-svc/test/verification.test.ts`: "is never done by whoever enrolled or counted them"                                |
| ... nor decide for them                               | —                    | `services/registry-svc/test/kyb.test.ts`: "gives each decision to its roles, and never forward to whoever enrolled them"              |
| Whoever verifies does not approve                     | —                    | `services/registry-svc/test/verification.test.ts`: "come before approval, and whoever verified does not approve"                      |
| Call-backs are made by somebody independent           | —                    | `services/registry-svc/test/verification.test.ts`: "are made by somebody who had nothing to do with them, and hidden from the others" |
| No member of staff sets a payout number               | —                    | `services/registry-svc/test/kyb.test.ts`: "cannot be set by any member of staff (§5.4)"                                               |
| A changed number is looked at before it is paid       | —                    | `services/registry-svc/test/kyb.test.ts`: "stops payments when it replaces one that was already checked (EGR-4)"                      |
| Whoever proposes an agent does not approve them       | Yes                  | `services/registry-svc/test/kyb.test.ts`: "is proposed by one person, approved by another, and can be suspended for good"             |
| Whoever makes a batch does not approve it             | Yes                  | `services/payout-svc/test/batches.test.ts`: "the maker cannot approve their own batch, whatever their roles"                          |
| A large batch needs two approvers                     | —                    | `services/payout-svc/test/batches.test.ts`: "a batch above the threshold needs two different people"                                  |
| An admin approves no batch                            | —                    | `services/payout-svc/test/batches.test.ts`: "an admin cannot approve, also with the approver's role"                                  |
| ... lifts no stop                                     | —                    | `services/payout-svc/test/dispatch.test.ts`: "many may stop, only finance approvers lift, and never with the admin role"              |
| ... refunds no gift                                   | —                    | `services/donation-svc/test/refunds.test.ts`: "an admin refunds nothing, also with the approver's role (§5.4)"                        |
| An unknown payment is settled by two people           | Yes                  | `services/payout-svc/test/unknown.test.ts`: "it arrived: confirmed, once another person agrees"                                       |
| An adjustment is made by two people, neither an admin | Two people           | `services/recon-svc/test/cases.test.ts`: "is adjusted by two people, and the ledger stays balanced"                                   |
| Allegations are read by integrity officers only       | —                    | `services/vault-svc/test/app.test.ts`: "of what was said of staff is for integrity officers alone, admins included (D41)"             |

**One person can still, by decision:** refund a gift that no payout used (D20), allocate gifts to a programme, and change a programme's risk thresholds. All need a reason or are audited.

## Personal data in logs and events

- **Events:** a payload field with a personal name cannot be defined, and unknown fields are refused. Since this review no event may have a free-text field either, unless it is listed with a reason: `packages/contracts/test/free-text.test.ts`: "no event has a field for free text, but those that are known to be safe". One is typed by people, the reason on the audit trail, and it is scrubbed (S5).
- **Logs and traces:** redacted by field name and by pattern, spans as well: `packages/logger/test/telemetry-redaction.test.ts`: "carry no PII in the name, attributes, status or recorded exceptions".
- **Service by service**, tests put real-looking data in and look for it in rows, events and logs: `services/registry-svc/test/kyb.test.ts`: "leave no personal data in the registry, its events or its logs"; `services/vault-svc/test/app.test.ts`: "gives a token per value, and leaves nothing readable in rows, events or logs"; `services/payout-svc/test/dispatch.test.ts`: "no number is stored, sent through RabbitMQ or logged"; `services/donation-svc/test/mpesa.test.ts`: "is nowhere in the database or the logs, though Safaricom's id ends with it"; `services/signin-svc/test/app.test.ts`: "keeps no secret and no address readable: not in the database, the events or the logs".

## Findings

Severity is what it would mean if this ran with real money and people. **Accepted** is by a decision, or for as long as this is a demo. **Open** is still to do.

| #   | Finding                                                                                                                                         | Severity | Status   | Why, or what was done                                                                                                                                                                                                                                                                                                                                        |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S1  | Somebody with both `admin` and `finance_approver` could refund gifts and approve reconciliation adjustments; only payouts refused them          | Medium   | Fixed    | One check, `refuseAdmins` in `packages/service`, now guards refunds, declined refunds, adjustments, batches, resolutions and stops, with tests                                                                                                                                                                                                               |
| S2  | Calls to PayPal, Daraja, Vault and two of our services followed redirects, which could carry credentials or data to another host                | Low      | Fixed    | They refuse redirects like all other calls, and `scripts/security.test.ts` keeps it so                                                                                                                                                                                                                                                                       |
| S3  | Kafka asked for no sign-in, and all services shared one RabbitMQ user. Whoever reached Kafka could forge a gift or an audit event               | High     | Fixed    | ADR-0016: each service signs in, writes and reads only the topics that one table gives it, and nobody else gets in. `packages/inbox/test/access.test.ts` tries every service on every topic of a real broker, and `infra:check` asks the running one. On AWS's MSK it is not proven yet                                                                      |
| S4  | Between services, databases and brokers the traffic is not encrypted                                                                            | Medium   | Accepted | All of it stays inside one machine, locally and on the AWS demo. The `production-shape` profile encrypts it all but the last step, from its load balancer to the gateway                                                                                                                                                                                     |
| S5  | Names, and plain ID numbers of 8 or 9 digits, are not recognised in reasons that staff type, so they could reach the audit trail                | Low      | Accepted | Phones, emails, cards and distinctive IDs are scrubbed. A name cannot be told from other words; only auditors read the trail                                                                                                                                                                                                                                 |
| S6  | While Redis is down there are no rate limits                                                                                                    | Low      | Accepted | Turning every donor and officer away is worse. It is logged as an error, `/ready` fails, and the risk rules and link limits count in Postgres                                                                                                                                                                                                                |
| S7  | §5.5 asks for a retention period for each field and a purge job. Only sign-ins, idempotency keys, risk data and the ledger's outbox are cleared | Medium   | Open     | No real person's data is held. How long rejected people's records, photos and consent are kept is a decision of the owner, not of the code; the job follows it                                                                                                                                                                                               |
| S8  | Staff passwords are not compared with lists of leaked ones                                                                                      | Low      | Open     | Staff also need a one-time code, passwords have 12 characters or more, and guessing is slowed. Keycloak can take such a list                                                                                                                                                                                                                                 |
| S9  | A donor cannot see or end their other sessions, and a link lasts 15 minutes where ASVS says 10                                                  | Low      | Accepted | A donor's session shows gifts and can cancel or take back their own. A copied one ends itself. 15 minutes is ADR-0008's choice, as emails can be slow                                                                                                                                                                                                        |
| S10 | Other people's container images are named by tag, and are not scanned for known holes                                                           | Medium   | Open     | Our own image is built from a base named by digest, holds no npm, and is scanned at every push and before each deploy: a high or critical hole that a newer version closes stops both (PLAN 5.4). Those without a fix do not, and its Debian base has some, critical ones too. The images of Postgres, Kafka, Keycloak and the others are still taken by tag |
| S11 | One finance approver can refund a gift alone                                                                                                    | Medium   | Accepted | The owner's decision for now (D20, D23). The money can only go back to whoever gave it, with a reason, on the audit trail                                                                                                                                                                                                                                    |
| S12 | The local Vault's unseal key is in `.env`, beside its data                                                                                      | Low      | Accepted | D25: a developer's machine with made-up people. On AWS the secrets are in SSM, encrypted with KMS                                                                                                                                                                                                                                                            |
| S13 | Nine services may write to `audit.events`, and one that is taken over could write there in another's name                                       | Medium   | Open     | The owner's decision for now (D52). It takes a service's own password, not just a way into the network, and what is written cannot be changed. Signing each event with its service's key would close it                                                                                                                                                      |

**Scans on 2026-12-26:** `npm audit` found nothing, and all 511 packages have verified signatures. gitleaks reads the whole history at every push (`.github/workflows/ci.yml`).

**How soon holes in dependencies are closed:** critical or high at once, since they turn CI red; moderate within 30 days; low with the next update.
