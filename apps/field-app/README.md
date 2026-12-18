# field-app

Uplifta Field: census and enrollment on an officer's phone, for days without a network (spec §9.3). Records stay on the phone for now; sending them comes with PLAN 3.7.

```sh
npm run dev -w @uplifta/field-app        # http://localhost:5173; needs `npm run infra:up` and the services
npx playwright install chromium          # once, for the tests
npx vitest run apps/field-app            # the journeys in a real browser, about two minutes; needs Docker
SCREENSHOTS=/some/folder npx vitest run apps/field-app   # the same, with a picture of every page
```

Sign in as `field-officer`, with `DEMO_USER_PASSWORD` and a code made from `DEMO_USER_OTP_SECRET`, both in `.env`. The service worker exists only in the built app: `npm run build`, then `npm run preview -w @uplifta/field-app`.

## How it works

- **Once with a network:** the officer signs in, chooses a PIN and gets their assignments: the programmes and target areas the registry lets them see. After that the PIN opens the app anywhere.
- **Consent comes first** (KYB-2). It is read out in the family's language and given by signature or voice. After a no, nothing is kept.
- **Every change is saved at once** as a draft, because opening the camera can end the app on a small phone.
- **Values are checked as the vault checks them** (`src/checks.ts`; a test compares the two), since a mistake found days later means another visit.
- **A photo is never required.** It is made smaller, which also removes the place and time a camera writes into it.
- **The header always shows** how many records wait and whether there is a network.

## What protects the data

- `src/safe.ts` is the only place where anything about a family is stored. Records, drafts, photos and recordings are encrypted with a random key (AES-256-GCM), and that key with one made from the PIN (PBKDF2, 600,000 rounds).
- After ten wrong PINs in a row the phone is wiped. A try is counted before the PIN is looked at, so closing the app wins none. After five minutes unused the app locks.
- What stays readable without the PIN: how many records there are, and their ids and times.
- **A six-digit PIN does not stop somebody who copies the phone's storage** and tries every PIN elsewhere. Wiping does not help there. The phone's own lock and encryption have to.
- **A forgotten PIN means lost records.** Nobody can look it up.
- Sign-in tokens are in memory only.

## The code

- `src/field.tsx`: the state of the app. `src/pages/`: one file per page. `src/text.ts`: all words. English and Swahili are complete; Chichewa and Setswana are stubs that fall back to English.
- `pwa.ts`: makes the manifest and the service worker. It keeps the app's own files and never an answer of the gateway. A new version takes over once the app was closed.
- `csp.ts`: what the pages may load and talk to.
- `test/stack.ts`: the built app, the real gateway and registry. Keycloak is a stand-in.
