# OWASP ASVS 5.0, level 2

Where Uplifta stands against the [Application Security Verification Standard](https://github.com/OWASP/ASVS/tree/v5.0.0), as §5.4 asks. Judged on 2026-12-26 by reading the code, and by the project itself, not by an auditor. S-numbers are findings in the [threat model](threat-model.md#findings).

**One line is one section** of the standard, for its requirements of levels 1 and 2 together. A section is **Met** only if we know of none that fails, and **Partly** if at least one does. Sections with level 3 requirements only are left out.

| Met | Partly | Not met | Not applicable |
| --- | ------ | ------- | -------------- |
| 36  | 30     | 1       | 8              |

## V1 Encoding and Sanitization

| Section                                     | Status         | Why                                                                                                              |
| ------------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------- |
| V1.1 Encoding and Sanitization Architecture | Met            | Bodies are parsed once, by Zod. React and `JSON.stringify` encode at the end                                     |
| V1.2 Injection Prevention                   | Met            | Parameterised SQL: what is built into a query is our own constants. No shell is run. Path parameters are encoded |
| V1.3 Sanitization                           | Met            | No `eval`, no `innerHTML`. Emails escape what they show. No address to call is taken from a caller               |
| V1.4 Memory, String, and Unmanaged Code     | Not applicable | No unmanaged code of ours                                                                                        |
| V1.5 Safe Deserialization                   | Met            | JSON only, checked by strict schemas. No XML                                                                     |

## V2 Validation and Business Logic

| Section                                          | Status | Why                                                                                                                         |
| ------------------------------------------------ | ------ | --------------------------------------------------------------------------------------------------------------------------- |
| V2.1 Validation and Business Logic Documentation | Met    | Schemas in code, rules in `docs/spec/`                                                                                      |
| V2.2 Input Validation                            | Met    | Every service checks for itself; the apps' own checks are only for people's convenience                                     |
| V2.3 Business Logic Security                     | Met    | States change only from the expected one, in transactions and under locks; the database refuses doubles                     |
| V2.4 Anti-automation                             | Met    | Limits per address and person, on sign-in links, on vault questions, and against card testing. Off while Redis is down (S6) |

## V3 Web Frontend Security

| Section                                    | Status | Why                                                                                                                                     |
| ------------------------------------------ | ------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| V3.2 Unintended Content Interpretation     | Met    | `nosniff`, `default-src 'none'` on the API, text shown by React only                                                                    |
| V3.3 Cookie Setup                          | Partly | `__Secure-`, `HttpOnly`, `SameSite=Strict`. Not `__Host-`, because the cookie is limited to the sign-in path, which that prefix forbids |
| V3.4 Browser Security Mechanism Headers    | Met    | HSTS, CSP, CORS by list, `frame-ancestors`, `no-referrer`. For the apps on AWS CloudFront sends them: written, not applied yet          |
| V3.5 Browser Origin Separation             | Met    | Bearer tokens, and an origin check where a cookie is used. GET changes nothing. Each app has its own origin                             |
| V3.7 Other Browser Security Considerations | Met    | Redirects only to the sign-in page that was built in                                                                                    |

## V4 API and Web Service

| Section                                | Status         | Why                                                                                      |
| -------------------------------------- | -------------- | ---------------------------------------------------------------------------------------- |
| V4.1 Generic Web Service Security      | Met            | Content types are declared. Headers from outside that we set ourselves are not passed on |
| V4.2 HTTP Message Structure Validation | Met            | Node's own HTTP parser, and bodies sent on with a length of their own                    |
| V4.3 GraphQL                           | Not applicable | No GraphQL                                                                               |
| V4.4 WebSocket                         | Not applicable | No WebSockets                                                                            |

## V5 File Handling

| Section                          | Status | Why                                                                                                                                  |
| -------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| V5.1 File Handling Documentation | Met    | `services/vault-svc/README.md` and ADR-0010                                                                                          |
| V5.2 File Upload and Content     | Partly | Kind, size and hash are checked, and a photo is decoded. Recordings and signatures are not opened to see that they are what they say |
| V5.3 File Storage                | Met    | Encrypted in Postgres under our own token. No file names or paths from outside                                                       |
| V5.4 File Download               | Partly | Given as data to a page, with no file name. No virus scan: staff see them inside the app only                                        |

## V6 Authentication

| Section                                               | Status | Why                                                                                                                     |
| ----------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------- |
| V6.1 Authentication Documentation                     | Partly | Both ways to sign in are documented (ADR-0006, ADR-0008). There is no list of words that passwords may not hold         |
| V6.2 Password Security                                | Partly | Keycloak: 12 characters or more, no rules on kinds, no forced change. Not compared with leaked passwords (S8)           |
| V6.3 General Authentication Security                  | Met    | Guessing is slowed. Staff need a second factor, which the gateway checks too. The bootstrap admin has a random password |
| V6.4 Authentication Factor Lifecycle and Recovery     | Partly | No password hints. Nobody can reset their own password; how an admin does it is not written down                        |
| V6.5 General Multi-factor authentication requirements | Partly | One-time codes work once. Donors' links are 256 random bits, but last 15 minutes instead of 10 (S9)                     |
| V6.6 Out-of-Band authentication mechanisms            | Partly | Links work once and are limited in number. One can be opened in another browser than the one that asked, on purpose     |
| V6.8 Authentication with an Identity Provider         | Met    | Two issuers, told apart by the token's type; signature, audience and second factor are checked                          |

## V7 Session Management

| Section                                      | Status | Why                                                                                                                                                 |
| -------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| V7.1 Session Management Documentation        | Partly | Lifetimes are in ADR-0008 and the realm. How many sessions one person may have is not decided                                                       |
| V7.2 Fundamental Session Management Security | Met    | Checked by the gateway. Donors' secrets are random, kept as hashes, and new at each renewal                                                         |
| V7.3 Session Timeout                         | Partly | Staff: 30 minutes idle, 10 hours at most. Donors: 30 days since signing in, with no idle limit                                                      |
| V7.4 Session Termination                     | Partly | Signing out ends the session at its source; a token already given lives up to 5 minutes. Keycloak's admins can end staff sessions, nobody a donor's |
| V7.5 Defenses Against Session Abuse          | Partly | An address cannot be changed at all. Nobody sees a list of their own sessions (S9)                                                                  |
| V7.6 Federated Re-authentication             | Met    | A session starts only by signing in, and the apps ask Keycloak again after a reload                                                                 |

## V8 Authorization

| Section                                 | Status | Why                                                                            |
| --------------------------------------- | ------ | ------------------------------------------------------------------------------ |
| V8.1 Authorization Documentation        | Met    | Roles in §5.4, by field in `services/vault-svc/README.md`                      |
| V8.2 General Authorization Design       | Met    | By route, by country and programme, by owner, and by field in the vault        |
| V8.3 Operation Level Authorization      | Met    | In the services. The apps only hide what would be refused                      |
| V8.4 Other Authorization Considerations | Met    | Countries and programmes stand in for tenants, and are checked on every record |

## V9 Self-contained Tokens

| Section                         | Status | Why                                                                    |
| ------------------------------- | ------ | ---------------------------------------------------------------------- |
| V9.1 Token source and integrity | Met    | RS256 and EdDSA only, each with its own keys, never named by the token |
| V9.2 Token content              | Met    | Type, audience, times and greatest age are checked                     |

## V10 OAuth and OIDC

| Section                               | Status         | Why                                                                                                                                   |
| ------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| V10.1 Generic OAuth and OIDC Security | Partly         | `state` and PKCE bind an answer to its request. Staff tokens are in the page's memory, not behind a server (D19)                      |
| V10.2 OAuth Client                    | Met            | PKCE and `state`, and one authorization server                                                                                        |
| V10.3 OAuth Resource Server           | Met            | Audience, `sub`, roles and the second factor are checked                                                                              |
| V10.4 OAuth Authorization Server      | Met            | Exact redirect addresses, the code flow with PKCE only, refresh tokens good once and for a session. Tested against a real Keycloak    |
| V10.5 OIDC Client                     | Partly         | The ID token is used for signing out only; who somebody is comes from the access token, as the gateway checked it. No `nonce` is sent |
| V10.6 OpenID Provider                 | Not applicable | We are no provider for others                                                                                                         |
| V10.7 Consent Management              | Not applicable | Our own apps only: no consent is asked                                                                                                |

## V11 Cryptography

| Section                                         | Status | Why                                                                                                                         |
| ----------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------- |
| V11.1 Cryptographic Inventory and Documentation | Partly | The inventory is below. Rotation is built for Vault's key only; a runbook comes with PLAN 5.6                               |
| V11.2 Secure Cryptography Implementation        | Partly | Node's and the browser's own crypto, and Vault. The vault's key can change its version; other uses have one fixed algorithm |
| V11.3 Encryption Algorithms                     | Met    | AES-256-GCM only, bound to its place where it could be moved                                                                |
| V11.4 Hashing and Hash-based Functions          | Met    | SHA-256 and HMAC. PBKDF2 with 600,000 rounds for the phone's PIN. Keycloak hashes passwords                                 |
| V11.5 Random Values                             | Met    | `randomBytes`, `getRandomValues`. `Math.random` only spreads out retries                                                    |
| V11.6 Public Key Cryptography                   | Met    | Ed25519 between services and for agents, ECDSA P-256 on officers' phones, RS256 in Keycloak                                 |

## V12 Secure Communication

| Section                                                 | Status  | Why                                                                                                                                       |
| ------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| V12.1 General TLS Security Guidance                     | Partly  | CloudFront decides on AWS, not applied yet. Its own certificate still allows old TLS versions; a domain of ours would be needed to choose |
| V12.2 HTTPS Communication with External Facing Services | Partly  | HTTPS only at CloudFront, not applied yet. Locally all is `localhost`                                                                     |
| V12.3 General Service to Service Communication Security | Not met | Plain traffic inside one machine (S4). To providers TLS is used and checked                                                               |

## V13 Configuration

| Section                                   | Status | Why                                                                                                                                                                        |
| ----------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V13.1 Configuration Documentation         | Partly | Providers are in `docs/sandboxes.md`, services in §3. No single list of all connections                                                                                    |
| V13.2 Backend Communication Configuration | Partly | Services, databases and brokers sign in, each with its own key, role or password and only the rights it needs (ADR-0016). No list of allowed outside addresses is enforced |
| V13.3 Secret Management                   | Partly | SSM and KMS on AWS, where each service gets only its own secrets. Locally `.env`, as D25 says                                                                              |
| V13.4 Unintended Information Leakage      | Partly | The image has no `.git`, and Caddy lets only the API and sign-in through. `/metrics` asks for no token, but cannot be reached from outside                                 |

## V14 Data Protection

| Section                             | Status | Why                                                                                                               |
| ----------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------- |
| V14.1 Data Protection Documentation | Partly | Tokenised fields and their readers are listed by kind. How long each is kept is not (S7)                          |
| V14.2 General Data Protection       | Partly | Nothing personal in addresses, except callbacks' secrets, which logs leave out. Nothing is cached. No purge (S7)  |
| V14.3 Client-side Data Protection   | Partly | `no-store`; tokens in memory only. Officers' phones keep personal data offline on purpose, encrypted behind a PIN |

## V15 Secure Coding and Architecture

| Section                                            | Status | Why                                                                                                                                                           |
| -------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V15.1 Secure Coding and Architecture Documentation | Partly | `package-lock.json` is the inventory of packages, and the [threat model](threat-model.md#findings) says how soon holes are closed. Images are not in it (S10) |
| V15.2 Security Architecture and Dependencies       | Partly | Packages are checked at every push. Our own image is scanned, other people's are not (S10). The simulator is part of the demo on purpose                      |
| V15.3 Defensive Coding                             | Met    | Answers and bodies are strict schemas. No server follows a redirect (S2). Only named proxies are believed                                                     |

## V16 Security Logging and Error Handling

| Section                              | Status | Why                                                                                                                          |
| ------------------------------------ | ------ | ---------------------------------------------------------------------------------------------------------------------------- |
| V16.1 Security Logging Documentation | Partly | `packages/logger` and `infra/README.md` say what is logged and where. No full inventory                                      |
| V16.2 General Logging                | Met    | JSON in UTC with service, trace and person; personal data is left out                                                        |
| V16.3 Security Events                | Partly | Refused tokens and callers are logged, donors' sign-ins audited. Keycloak keeps its own events for 30 days, not sent to Loki |
| V16.4 Log Protection                 | Partly | JSON, so no line can be forged. The audit trail shows changes; ordinary logs do not, and are on the same machine             |
| V16.5 Error Handling                 | Met    | A code and a trace id, never the error's text. Payouts, idempotency and the vault fail closed                                |

## V17 WebRTC

| Section           | Status         | Why       |
| ----------------- | -------------- | --------- |
| V17.1 TURN Server | Not applicable | No WebRTC |
| V17.2 Media       | Not applicable | No WebRTC |
| V17.3 Signaling   | Not applicable | No WebRTC |

## Keys and what they are for

| Key                                  | Algorithm                                              | Where it is                                           | Changed by                                                        |
| ------------------------------------ | ------------------------------------------------------ | ----------------------------------------------------- | ----------------------------------------------------------------- |
| Vault's master key for personal data | AES-256-GCM, in Vault                                  | Never leaves Vault                                    | `npm run infra:rotate-key`; data keys are wrapped anew each night |
| Vault's key for the blind index      | HMAC-SHA-256, in Vault                                 | Never leaves Vault                                    | Not built: every index entry would have to be made again          |
| A key for each value and file        | AES-256-GCM                                            | Beside the value, wrapped by the master key           | Wrapped anew with the master key                                  |
| Each service's signing key           | Ed25519                                                | The service's environment; all have the public halves | By hand, for all services together                                |
| Keycloak's realm key                 | RS256                                                  | Keycloak's database                                   | In Keycloak                                                       |
| Sealing keys for donors' addresses   | HKDF, AES-256-GCM and HMAC-SHA-256                     | `donation-svc` and `signin-svc`, one each             | Not built                                                         |
| Secrets in callback addresses        | HMAC-SHA-256                                           | `donation-svc`, `payout-svc` and `notify-svc`         | By hand; addresses already given stop working                     |
| Independent agents' keys             | Ed25519                                                | With the agent; we hold the public half               | A new agent is proposed and approved                              |
| Each officer's phone                 | ECDSA P-256 to sign, and AES-256-GCM opened by the PIN | On the phone                                          | Registering the phone again                                       |
