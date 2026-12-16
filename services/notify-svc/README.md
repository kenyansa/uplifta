# notify-svc

Sends emails: gift receipts, refunds, and donors' sign-in links. It stores no address. For a receipt it asks `donation-svc` for one when it sends (ADR-0008). Locally every email ends in Mailpit: <http://localhost:18025>.

An event only notes that an email is due, in the same transaction as its inbox entry. A worker then sends it, and tries again for about two days if something is down.

Runs on port 4009, with its own database and role, `notify_svc` (ADR-0001).

```sh
npm run dev -w @uplifta/notify-svc   # needs `npm run infra:up`
npm test -- --project notify-svc     # needs Docker
```

| Path                   | Answers                                                         |
| ---------------------- | --------------------------------------------------------------- |
| `POST /emails/sign-in` | for `signin-svc`: sends a sign-in link at once                  |
| `/health`              | the process is up (dependencies not checked)                    |
| `/ready`               | its dependencies are usable; 503 and the failing check when not |
| `/metrics`             | Prometheus metrics                                              |

- `src/app.ts`: routes. Each declares Zod schemas for its input and responses, and who may call it (`packages/auth/README.md`).
- `src/server.ts`: opens resources (database, relay, consumers) and closes them on shutdown.
- `src/main.ts`: starts telemetry before anything else is loaded; rarely changes.
- `migrations/`: `<timestamp>_<name>.sql`, applied on start.
