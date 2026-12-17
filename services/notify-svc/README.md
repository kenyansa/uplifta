# notify-svc

Sends text messages to beneficiaries when their money has arrived, and emails to donors: gift receipts, refunds and sign-in links.

## Emails

The service stores no address. For a receipt it asks `donation-svc` for one when it sends (ADR-0008). Locally every email ends in Mailpit: <http://localhost:18025>.

An event only notes that an email is due, in the same transaction as its inbox entry. A worker then sends it, and tries again for about two days if something is down.

## Text messages

A payment that is `confirmed` notes one message, however often the event comes. When it is sent, the service asks `registry-svc` for the language and the phone's token, and `vault-svc` for the number (audited there). Neither the number nor its token is stored or logged.

- **Languages:** English and Swahili (`src/sms-templates.ts`). Everybody else gets English for now, also Malawi's Chichewa speakers. Every message fits 160 plain characters.
- **Every message has a number to call**, `BENEFICIARY_HELP_NUMBER`. Until PLAN 4.3 it is a placeholder, `0800 000 000`.
- **Where they go:** to Mailpit, as an email to `<number>@sms.test`. With `SMS_PROVIDER=africastalking` they go through Africa's Talking's sandbox, all to one phone, `SMS_SANDBOX_PHONE`, because the sandbox refuses the demo's made-up numbers. Any other address or user name is refused at start.
- **How they end** (`sms.status`): `sent`, `no_phone` (paid to a bank), `refused` (the provider says the number will never work) or `failed` (two days of trying). The last two are errors in the log.
- **After a lost answer a message may arrive twice**, because the provider takes repeats. The reference in it shows that it is the same payment.

```sh
npm run test:sms    # calls the real sandbox; needs its key in .env
```

## Running it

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

- `src/events.ts`: which event asks for which message; `src/sending.ts`: the workers.
- `src/app.ts`: routes. Each declares Zod schemas for its input and responses, and who may call it (`packages/auth/README.md`).
- `src/server.ts`: opens resources (database, relay, consumers) and closes them on shutdown.
- `src/main.ts`: starts telemetry before anything else is loaded; rarely changes.
- `migrations/`: `<timestamp>_<name>.sql`, applied on start.
