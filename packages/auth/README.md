# @uplifta/auth

Who is calling, and what they may do (spec §5.4). Services rarely use it directly: `@uplifta/service` checks every request with it.

## In a service

Every route says who may call it. One that does not stops the service from starting.

```ts
app.post(
  "/batches/:id/approve",
  { config: { access: { users: ["finance_approver"] } }, schema },
  async (request) => {
    const batch = await load(request.params.id);
    requireScope(request, { country: batch.country, programmeId: batch.programmeId });
    await approve(batch, principalOf(request)); // who it was, for the audit trail
  },
);
```

- **`access`** names roles and services. Anyone else is refused. No role includes another, so an `admin` who is not named is refused too.
- **`requireScope`** checks the caller's countries and programmes against the record's. A user with none listed reaches none; `*` means all. Services have no scope: the endpoints they may call are their whole limit.
- **Separation of duties** ("not the person who created it") depends on the record, so the service that owns the record checks it.

| Answer | `code`             | Why                                                    |
| ------ | ------------------ | ------------------------------------------------------ |
| 401    | `unauthenticated`  | no bearer token                                        |
| 401    | `token_expired`    | refresh it and try again                               |
| 401    | `invalid_token`    | anything else wrong with it; the log says what         |
| 401    | `mfa_required`     | a staff token from a sign-in without a one-time code   |
| 403    | `forbidden`        | the route does not name this role or service           |
| 403    | `out_of_scope`     | another country or programme                           |
| 503    | `auth_unavailable` | Keycloak's keys cannot be fetched, so nobody is let in |

## The two kinds of token

|          | A user's                                | A service's                        |
| -------- | --------------------------------------- | ---------------------------------- |
| Made by  | Keycloak, at sign-in                    | the calling service, for each call |
| Signed   | RS256, Keycloak's key                   | Ed25519, the service's own key     |
| `typ`    | `at+jwt`                                | `uplifta-service+jwt`              |
| Audience | `uplifta-api`: every service            | the one service being called       |
| Lives    | 5 minutes                               | 1 minute, whatever it says         |
| Carries  | id, roles, countries, programmes, `amr` | its name                           |

The type decides which rules apply, and each kind fails the other's, so a service token cannot be used as a user. A service's public key is looked up by its name, so it can sign only as itself.

To call another service:

```ts
const tokens = serviceTokens("payout-svc"); // reads its private key from the environment
headers.authorization = `Bearer ${await tokens.for("ledger-svc")}`;
```

## Settings

| Variable                             | What                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------ |
| `AUTH_ISSUER`                        | the realm, exactly as in `iss`; defaults to the local one outside production         |
| `AUTH_JWKS_URL`                      | its keys, when the service reaches it at another address than users do               |
| `SERVICE_PUBLIC_KEYS`                | every service's public key; not secret                                               |
| `SERVICE_PRIVATE_KEY` (production)   | this service's own key, and no other's                                               |
| `SERVICE_PRIVATE_KEY_<NAME>` (local) | the same, in the shared `.env`. Locally every process can therefore read all of them |

## In tests

`@uplifta/auth/testing` signs real tokens with keys of its own, checked by the real code. `whoMayCall` tries an endpoint as every role and every service; each service has one such test per endpoint, and it fails when an endpoint is added without one.

`test/keycloak/` loads the realm into a real Keycloak and signs in as each test user. It is not part of `npm test`, because Keycloak needs the whole machine to start: run `npm run test:realm`. CI runs both.
