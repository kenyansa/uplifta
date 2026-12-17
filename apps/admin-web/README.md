# admin-web

Uplifta Admin: where staff pay, and where auditors check it (spec §2). So far it has Programmes, Pay and Trace. The other modules are in the menu, marked "Later".

```sh
npm run dev -w @uplifta/admin-web        # http://localhost:5172; needs `npm run infra:up` and the services
npx playwright install chromium          # once, for the tests
npx vitest run apps/admin-web            # the journeys in a real browser, about four minutes; needs Docker
SCREENSHOTS=/some/folder npx vitest run apps/admin-web   # the same, with a picture of every page
```

Sign in as one of the realm's demo users (`finance-maker`, `finance-approver`, `finance-approver-2`, `auditor`, `admin` and others in `infra/keycloak/uplifta-realm.json`). The password and the secret for their one-time codes are `DEMO_USER_PASSWORD` and `DEMO_USER_OTP_SECRET` in `.env`.

- `src/modules.ts`: the modules, and which roles see them. This only decides what is shown. The gateway and the services decide what is allowed.
- `src/pages/`: one file per page. `src/text.ts` holds all words.
- `src/auth.ts`: signing in with Keycloak (code flow with PKCE). Tokens are kept in memory only (ADR-0006), so after a reload the page goes to Keycloak and straight back.
- `src/action.ts`: everything that changes something goes through `useAction`. It sends a double click once, and keeps the `Idempotency-Key` while an outcome is unknown, so trying again is the same request.
- `csp.ts`: what the page may load and whom it may talk to: itself and Keycloak. `AUTH_ISSUER` is read when the site is built.
- `test/stack.ts`: the real services, Vault, RabbitMQ and Kafka. Only Keycloak is a stand-in, `test/sign-in-server.ts`.

Batches and payments are followed by asking again: every 1.5 seconds while money moves, every 5 while a batch waits for people, and not at all once it is over.

Staff and beneficiaries appear by the last eight characters of their id. Tokens carry no names, and beneficiaries' names stay in `vault-svc`.
