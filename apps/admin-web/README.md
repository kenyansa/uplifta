# admin-web

Uplifta Admin: where staff run programmes, check who is in them, pay, and audit it all (spec §2). So far it has Programmes, Registry, Verify, Pay and Trace. Insights and Settings are in the menu, marked "Later".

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
- `src/reveal.tsx`: personal data, one value or file at a time, straight from `vault-svc` through gateway routes that keep nothing (ADR-0011). Each needs a reason, which the vault writes in the audit trail. The value lives in that component only: not in the query cache, not in storage, gone when the page is left or "Hide" is pressed.
- `src/area-map.tsx`: target areas drawn from their H3 cells, with no map beneath (D35).
- `csp.ts`: what the page may load and whom it may talk to: itself and Keycloak. `AUTH_ISSUER` is read when the site is built. Images and recordings may also be `blob:`, which only this page's script can make, from a file the vault gave it.
- `test/stack.ts`: the real services, Vault, RabbitMQ and Kafka. Only Keycloak is a stand-in, `test/sign-in-server.ts`.

Pay → Reconciliation (§8.5) is for finance and auditors: the match rate of each provider, open cases by age, what is at risk, and the queue. A case's owner settles it with a reason or proposes an adjustment; somebody else approves it, and only then does the ledger move.

Batches and payments are followed by asking again: every 1.5 seconds while money moves, every 5 while a batch waits for people, and not at all once it is over.

Staff and beneficiaries appear by the last eight characters of their id, or a beneficiary by their registration code. Tokens carry no names, and beneficiaries' names stay in `vault-svc`. Nobody is searched for by name (D34): the Registry finds people by a whole national ID or mobile number, which the gateway does not store either.
