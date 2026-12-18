# rail-simulator

Imitates the mobile-money and bank APIs that Uplifta pays through (spec §8.4), and misbehaves on request. No money moves. Runs on port 4011, with its own database and role, `rail_simulator` (ADR-0001).

```sh
npm run dev -w @uplifta/rail-simulator   # needs `npm run infra:up`
npx vitest run services/rail-simulator   # needs Docker
```

| Path                                   | Who                                  | Imitates                                                           |
| -------------------------------------- | ------------------------------------ | ------------------------------------------------------------------ |
| `/daraja/...`                          | its sign-in                          | Safaricom: M-Pesa Kenya                                            |
| `/mtn/disbursement/...`                | its sign-in                          | MTN MoMo Uganda                                                    |
| `/airtel/...`                          | its sign-in                          | Airtel Money, four countries                                       |
| `/vodacom/...`                         | its sign-in                          | Vodacom: M-Pesa Tanzania                                           |
| `/simple/<rail>/...`                   | an API key                           | Mpamba, Orange Money, banks (our own API)                          |
| `GET /settings`, `PUT /settings/:rail` | `admin`                              |                                                                    |
| `GET /statements/:rail/:day`           | `recon-svc`                          | the day's statement, as a CSV file                                 |
| `POST /people`                         | `admin`, `registry-svc` for the seed | a made-up person, and the numbers in their name                    |
| `POST /sim-swaps/lookups`              | `registry-svc`                       | when a number last got another SIM card, if `POST /people` said so |
| `POST /id-registries/:country/lookups` | `registry-svc`                       | a national ID register: the name and birth date of an ID           |
| `/health`, `/ready`, `/metrics`        | anyone inside                        |                                                                    |

Every sign-in is worked out from `RAIL_SIMULATOR_SECRET`, which the adapters in `packages/rails` have too. The providers' code here and the adapters there share nothing else, so that `test/contract.test.ts` really tests one against the other: the same tests for each of the eleven rails.

## Misbehaving

`PUT /settings/:rail`, or `/api/rail-simulator/settings/:rail` through the gateway, takes all of these. Changes are audited.

| Setting               | Default | What happens                                                                    |
| --------------------- | ------- | ------------------------------------------------------------------------------- |
| `latency_ms`          | 50      | every answer takes this long                                                    |
| `settle_ms`           | 2000    | from accepting a payment to its end (`mpesa-tz` pays at once)                   |
| `lost_requests`       | 0       | no payment, and no answer                                                       |
| `lost_answers`        | 0       | **the payment is made**, but no answer: the case that §8.3 is about             |
| `insufficient_float`  | 0       | fails for want of our money                                                     |
| `unknown_accounts`    | 0       | nobody has that number                                                          |
| `wrong_names`         | 0       | the account is somebody else's                                                  |
| `lost_callbacks`      | 0       | none comes                                                                      |
| `duplicate_callbacks` | 0       | it comes twice                                                                  |
| `early_callbacks`     | 0       | it comes before the answer to the request, and "still working on it" after both |

All but the first two are in how many payments out of a hundred.

## Rules worth knowing

- **How a payment ends is decided when it is accepted** and shows once its time has come. One reference is one payment, however often it is sent.
- **A callback is sent once**, as most providers do. If nobody takes it, the status query has to find out.
- **Callbacks go only to `RAIL_CALLBACK_BASE_URL`'s host** (payout-svc on this machine if it is empty).
- **Phone and account numbers are not kept.** The name behind a number is made up from it, so it is the same each time, unless `POST /people` gave the number to somebody: then it is theirs. Such a number is kept as a hash.
- A malformed request gets Uplifta's own kind of error, not the provider's.

The code: `src/payments.ts` the inside of every provider, `src/providers/` what each looks like from outside, `src/people.ts` the ID registers, `src/settings.ts` the misbehaving.
