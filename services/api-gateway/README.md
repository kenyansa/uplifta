# api-gateway

The single way in from outside (spec §3). Runs on port 4000, with its own database and role, `api_gateway`, and Redis.

```sh
npm run dev -w @uplifta/api-gateway   # needs `npm run infra:up`
npm test -- --project api-gateway     # needs Docker

curl -H "Authorization: Bearer $(npm run -s token -- auditor)" localhost:4000/api/audit/verify
```

| Path                                                                             | Goes to          |
| -------------------------------------------------------------------------------- | ---------------- |
| `GET /api/ledger/accounts`, `/accounts/:code`, `.../statement`, `/entries/:id`   | `ledger-svc`     |
| `GET /api/ledger/fx-rates/latest`, `/fx-rates/:rate_id`                          | `ledger-svc`     |
| `/api/donations...`, `/api/monthly-gifts...`, `POST /api/webhooks/paypal`        | `donation-svc`   |
| `GET /api/giving-options`, `/api/refund-requests...`                             | `donation-svc`   |
| `POST /api/sign-in/links`, `/api/sign-in/session...`                             | `signin-svc`     |
| `GET /api/risk/decisions`, `/api/risk/blocks...`                                 | `risk-svc`       |
| `/api/programmes...`, `GET /api/cycles/:id`                                      | `registry-svc`   |
| `/api/grievances...`                                                             | `registry-svc`   |
| `/api/insights/...` (impact: guests too)                                         | `insights-svc`   |
| `/api/payout-batches...`, `/api/payout-stops...`                                 | `payout-svc`     |
| `/api/payout-reviews`, `/api/payout-transfers...`, `/api/payout-resolutions...`  | `payout-svc`     |
| `POST /api/rail-callbacks/mpesa-ke/...`, only from Safaricom's sandbox           | `payout-svc`     |
| `POST /api/beneficiary-channel/ussd/...`, `/sms/...`, from Africa's Talking      | `notify-svc`     |
| `/api/rail-simulator/settings...`                                                | `rail-simulator` |
| `/api/recon/cases...`, `/api/recon/adjustments...`, `/api/recon/report`, `/days` | `recon-svc`      |
| `GET /api/audit/verify`, `/api/audit/events`                                     | `audit-svc`      |
| `/health`, `/ready`, `/metrics`                                                  | itself           |

A path that is not in `src/routes.ts` does not exist for the outside. Do not route `/metrics` and `/ready` to the internet.

## What happens to a request

1. **Headers.** Security headers go on every answer. Only the web apps' origins (`CORS_ORIGINS`) may read answers, and never with cookies from another origin.
2. **Limit per address**, before the token is looked at: 300 at once, then 10 a second. An IPv6 `/64` counts as one address.
3. **Who is it?** The user's token is checked and then dropped: it is never stored, logged or passed on ([ADR-0006](../../docs/adr/0006-users-are-checked-at-the-edge.md)).
   Guests may give too: on those routes no token is fine, but one that is sent must be good. For a guest the service hears from the gateway itself.
4. **Limit per user:** 120 at once, then 4 a second.
5. **Idempotency**, for everything but `GET` (below).
6. **On to the service**, with a signed context that says who the user is. The service decides whether they may. Only listed headers pass, in either direction. The two giving routes also learn the caller's network, for the risk rules (§6.3).

The sign-in routes are different (ADR-0008): they alone see the donors' session cookie, take calls only from the web apps' own pages, and store no answer, because it holds a token.

Reads of personal data are `secret` (ADR-0011): staff revealing a field, viewing a photo or consent evidence (`/api/vault/...`, straight to `vault-svc`), and searching by an ID number. They take no Idempotency-Key, nothing of the request or the answer is stored, and the answer carries `cache-control: no-store`. A test lists them, and only reads may be among them.

Every request starts a trace of its own; a trace id sent from outside is ignored. Limits are kept in Redis. While it is down there are none, and each request logs an error.

## Idempotency-Key

Everything but `GET`, webhooks and the sign-in routes needs one: 16 to 128 letters, digits, dots, colons, dashes or underscores, best a UUID. It belongs to the user who sent it and is kept for a day.

| The key was used before                                            | Answer                                               |
| ------------------------------------------------------------------ | ---------------------------------------------------- |
| for the same request, which got an answer                          | that answer again, with `idempotency-replayed: true` |
| for a different method, path, query or body                        | 422 `idempotency_key_reused`                         |
| for the same request, which is still running                       | 409 `request_in_progress`; try again in a second     |
| for the same request, which ended in 5xx, 408, 425, 429 or silence | it goes to the service again, under the same key     |

The last row matters to services. After a timeout (504) nobody knows whether the work was done, so **a service must treat a repeated key as the same request**, backed by a unique constraint (spec §5.2). The gateway alone cannot prevent the second effect.

If the store is down, nothing that changes anything goes through (503).

The table holds no readable data: the key is stored as a hash, and the response is encrypted with a key made from it (`packages/idempotency`).

The code: `src/app.ts` is the order above, `src/routes.ts` what can be reached, `src/proxy.ts` the passing on, `src/rate-limit.ts` the limits, `src/config.ts` the settings.
