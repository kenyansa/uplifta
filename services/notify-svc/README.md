# notify-svc

Sends text messages to beneficiaries when their money has arrived, and emails to donors: gift receipts, refunds and sign-in links.

## Emails

The service stores no address. For a receipt it asks `donation-svc` for one when it sends (ADR-0008). Locally every email ends in Mailpit: <http://localhost:18025>.

An event only notes that an email is due, in the same transaction as its inbox entry. A worker then sends it, and tries again for about two days if something is down.

## Text messages

A payment that is `confirmed` notes one message, however often the event comes. When it is sent, the service asks `registry-svc` for the language and the phone's token, and `vault-svc` for the number (audited there). Neither the number nor its token is stored or logged.

- **Languages:** English and Swahili (`src/sms-templates.ts`). Everybody else gets English for now, also Malawi's Chichewa speakers. Every message fits 160 plain characters.
- **Every payment message says what to dial with a problem**: `BENEFICIARY_USSD_CODE`, the menu below (§8 EGR-6).
- **Where they go:** to Mailpit, as an email to `<number>@sms.test`. With `SMS_PROVIDER=africastalking` they go through Africa's Talking's sandbox, all to one phone, `SMS_SANDBOX_PHONE`, because the sandbox refuses the demo's made-up numbers. Any other address or user name is refused at start.
- **How they end** (`sms.status`): `sent`, `no_phone` (paid to a bank), `refused` (the provider says the number will never work) or `failed` (two days of trying). The last two are errors in the log.
- **After a lost answer a message may arrive twice**, because the provider takes repeats. The reference in it shows that it is the same payment.

```sh
npm run test:sms    # calls the real sandbox; needs its key in .env
```

## The beneficiary's menu, by USSD and SMS (§9.2 KYB-7)

Most beneficiaries have feature phones, so their own channel is USSD (§2). Africa's Talking calls `POST /ussd/<secret>` at each step of a session, and `POST /sms/incoming/<secret>` for each text message to us; both come through the gateway, and the secret in the address is the proof, since neither is signed (`src/channel.ts`).

- **The menu** (`src/ussd.ts`), in Swahili or English: 1 their status, 2 their last payment, 3 report a problem. A problem has a kind (money did not come, paid to someone else, someone took my money, a staff member or agent, something else) and their own words. Every screen fits 182 plain characters.
- **Who calls** is asked of `registry-svc` at each step: whoever's payout number it is (D43). A number that is nobody's sees nobody's status or payments, and may still report a problem. The last payment is the newest of the messages above.
- **A problem is a grievance in `registry-svc`** (D40), filed once per session or message, however often Africa's Talking asks. The caller is told its number, and that their payments are paused if it pauses them (D42); about staff, that only the integrity team sees it (D41).
- **A text message** is a grievance too; it may start with the menu's number for its kind, and is answered with the grievance's number. Africa's Talking sends it again until we answer 200, so a registry that is down gets 503.
- **Nothing keeps the caller's number**: not our database, not a log, not an event.
- `BENEFICIARY_HELP_NUMBER` is the hotline the menu names for "call to ask why"; a placeholder, `0800 000 000`, until there is one.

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
