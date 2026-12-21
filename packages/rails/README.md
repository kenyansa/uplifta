# rails

One interface, `PayoutRail`, for every way to pay a beneficiary (spec §8.4), and an adapter for each provider's API.

| Rail                                           | Adapter          | Answers with                  | Account name               |
| ---------------------------------------------- | ---------------- | ----------------------------- | -------------------------- |
| `mpesa-ke`                                     | `src/daraja.ts`  | callbacks, also to questions  | in the callback, once paid |
| `mtn-ug`                                       | `src/mtn.ts`     | a callback; questions at once | lookup                     |
| `airtel-ke`, `-ug`, `-tz`, `-mw`               | `src/airtel.ts`  | a callback; questions at once | lookup                     |
| `mpesa-tz`                                     | `src/vodacom.ts` | at once; no callbacks         | none                       |
| `mpamba-mw`, `orange-bw`, `bank-ke`, `bank-bw` | `src/simple.ts`  | a callback; questions at once | lookup                     |

`simulatedRails()` connects all of them to `services/rail-simulator`. `darajaSandbox()` connects M-Pesa in Kenya to Safaricom's sandbox instead, `mtnSandbox()` MTN in Uganda to MTN's, and `vodacomSandbox()` M-Pesa in Tanzania to Vodacom's. Any other address is refused. Airtel's shapes and codes are still from memory of its documentation: we have no keys for its sandbox yet, so its rails are the simulator until we do.

**In Safaricom's sandbox every payment goes to its test number**, whoever it is for, because any other number may belong to somebody. So the account name it reports is always "John Doe". What the sandbox was seen to do is in `docs/sandboxes.md`, and `test/daraja-sandbox.test.ts` uses its own words.

**In MTN's sandbox** payments go to a number that is nobody's, or to one of MTN's test numbers if the beneficiary's number stands for it (`mtnTestPhone`). It knows only euros, so one euro stands for one shilling. It gets no callback address and is asked instead (`callbackWithinS` is null). Its words are in `test/mtn-sandbox.test.ts`.

**In Vodacom's sandbox** every payment goes to its test number `000000000001`, and is paid while we wait. Our references go to it without their dashes. Its status query answers every question "Invalid Use Case", so a payment whose answer was lost there goes to manual review. Its words are in `test/vodacom-sandbox.test.ts`.

**`account` says who we are to a rail.** "Not found" is only worth something from the account that sent the payment: a new API user, or the simulator, has never heard of it. Whoever keeps attempts must save the account and ask from no other.

## What an answer means

| Answer                  | Meaning                                                           | What may follow                           |
| ----------------------- | ----------------------------------------------------------------- | ----------------------------------------- |
| `paid`                  | certain                                                           | book it                                   |
| `failed`                | certain: no money moved, and none will                            | a new attempt, with a new reference       |
| `not_sent`              | certain: the rail never looked at it (no sign-in, 429, not there) | the same attempt again, later             |
| `pending`               | the rail has it, or may have it                                   | wait, then `queryStatus`                  |
| `asked`                 | the rail will answer the question with a callback                 | wait for it                               |
| `RailUnclear` is thrown | **nobody knows**                                                  | `queryStatus`; never a new attempt (§8.3) |

`src/rail.ts` holds the rules that are the same for all:

- **"Not found" counts as failed only after `limits().notFoundIsFinalAfterS`**, counted from when the attempt was sent. Before that it is `pending`. Daraja is not even asked earlier, because its answer comes by callback and does not know the attempt's age.
- **The same reference sent again is `pending`**, not failed: how the first one went is what counts.
- **A 404 counts as "not found" only if the provider itself says so**, not if an address was wrong.
- **What a rail cannot pay is refused before anything is sent**: another currency, cents, too little or too much, a number of another country.
- **Callbacks are not signed**, so their address holds a secret, for one payment and one purpose: `/<rail>/<kind>/<reference>/<secret>`. Airtel has one address for all payments, so there the secret is the rail's. Callbacks come twice, late and in any order: `pending` never undoes `paid` or `failed`.
- **Errors never quote** what was sent or answered.

References must be version 4 UUIDs (MTN takes no other): use `randomUUID()` for attempts, not `uuidV7()`. Compare `amount` with what was ordered wherever a rail reports it. The smallest and largest amounts in `src/limits.ts` are rough figures.

```sh
npx vitest run packages/rails              # answers the simulator never gives
npx vitest run services/rail-simulator     # every rail against the simulator (needs Docker)
npm run test:daraja-payouts                # M-Pesa in Safaricom's real sandbox (needs its keys in .env, and Docker)
npm run test:mtn-payouts                   # MTN's real sandbox (needs its key in .env, and npm run mtn:user)
npm run test:vodacom-payouts               # Vodacom's real sandbox (needs its keys in .env)
```
