# rails

One interface, `PayoutRail`, for every way to pay a beneficiary (spec §8.4), and an adapter for each provider's API.

| Rail                                           | Adapter          | Answers with                  | Account name               |
| ---------------------------------------------- | ---------------- | ----------------------------- | -------------------------- |
| `mpesa-ke`                                     | `src/daraja.ts`  | callbacks, also to questions  | in the callback, once paid |
| `mtn-ug`                                       | `src/mtn.ts`     | a callback; questions at once | lookup                     |
| `airtel-ke`, `-ug`, `-tz`, `-mw`               | `src/airtel.ts`  | a callback; questions at once | lookup                     |
| `mpesa-tz`                                     | `src/vodacom.ts` | at once; no callbacks         | none                       |
| `mpamba-mw`, `orange-bw`, `bank-ke`, `bank-bw` | `src/simple.ts`  | a callback; questions at once | lookup                     |

`simulatedRails()` connects all of them to `services/rail-simulator`. **They refuse any other address for now**: the step that connects a real sandbox (2.7, 2.8, 4.2) adds its host. Airtel's and Vodacom's shapes and codes, and Daraja's for status queries and duplicates, are from memory of their documentation. Those steps must check them before a real sandbox is trusted.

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
```
