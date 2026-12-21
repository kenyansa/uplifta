# field-app

Uplifta Field: census and enrollment on an officer's phone, for days without a network, and two-way sync with the registry when there is one (spec §9.3).

```sh
npm run dev -w @uplifta/field-app        # http://localhost:5173; needs `npm run infra:up` and the services
npx playwright install chromium          # once, for the tests
npx vitest run apps/field-app            # the journeys in a real browser, and sync from Node; about eight minutes; needs Docker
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

## Sync (`src/sync.ts`)

- **The phone has a key of its own** (ECDSA P-256), made on it and kept under the PIN like everything else. It is registered when the officer first signs in. Every record and correction is signed with it when it is sent, so the registry knows which phone sent what and that nothing changed on the way.
- **Everything waits in an outbox**, numbered in order. A record and its place in the outbox are kept in one go, so a closed app loses neither. A correction that was never sent replaces the one before it.
- **Sync goes up, then down.** Photos and consent evidence first, in parts of 256 KiB that can be resumed. Then the records, ten at a time. Then what changed, by a cursor of the phone's own: the officer's programmes and areas, the state of their people, records corrected on another of their phones, and requests to correct.
- **Cut off at any point, it carries on next time.** What the registry took in is known by its id; sent again, it gets the same answer.
- **A correction names the revision it was made from** (D32). If the same record was changed on another phone first, or somebody already verified the person, it is held for review, and Home says so. Nothing is overwritten.
- **Once somebody decided about a person**, what the phone knew about them leaves it.
- **A revoked phone** is told so, and sync stops. What it still sends is quarantined for a risk analyst.
- `test/sync.test.ts` drives this code from Node against the real gateway, registry, vault-svc and Vault: 200 households cut off halfway, two phones of one officer, a revoked phone.

## What protects the data

- `src/safe.ts` is the only place where anything about a family is stored. Records, drafts, photos and recordings are encrypted with a random key (AES-256-GCM), and that key with one made from the PIN (PBKDF2, 600,000 rounds).
- After ten wrong PINs in a row the phone is wiped. A try is counted before the PIN is looked at, so closing the app wins none. After five minutes unused the app locks.
- What stays readable without the PIN: how many records and changes there are, and their ids and times.
- **A six-digit PIN does not stop somebody who copies the phone's storage** and tries every PIN elsewhere. Wiping does not help there. The phone's own lock and encryption have to.
- **A forgotten PIN means lost records.** Nobody can look it up.
- Sign-in tokens are in memory only.

## The code

- `src/field.tsx`: the state of the app. `src/pages/`: one file per page. `src/text.ts`: all words. English and Swahili are complete; Chichewa and Setswana are stubs that fall back to English.
- `pwa.ts`: makes the manifest and the service worker. It keeps the app's own files and never an answer of the gateway. A new version takes over once the app was closed.
- `csp.ts`: what the pages may load and talk to.
- `test/stack.ts`: the built app, the real gateway, registry, vault-svc and Vault. Keycloak is a stand-in.
