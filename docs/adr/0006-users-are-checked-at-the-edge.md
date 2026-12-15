# ADR-0006: Check users at the gateway, and pass a signed context to services

- **Status:** Accepted
- **Date:** 2026-12-15
- **Spec:** CLAUDE.md §3 (D19), §5.4

## Context

Users sign in with the identity provider and their app sends the access token it gets to `api-gateway`, the single public entry (§3). Something must decide whether that token is good, and each service must still know who is calling, because roles, countries and separation of duties are checked where the records are.

In step 1.4 every service accepted users' own tokens. Such a token is good at every service for five minutes, so each service a request touches could reuse it elsewhere, and every service depended on the identity provider's keys.

The spec calls the gateway a "BFF for the web apps". In that pattern the gateway keeps users' tokens and gives browsers a session cookie. That makes it a store of live credentials for every signed-in user, finance staff included.

## Decision

1. **The gateway checks users' tokens and keeps none.** Each request's token is verified (signature, issuer, audience, expiry, second factor for staff) and then dropped. It is not stored, cached, logged or passed on.
2. **Services receive a user context:** the user's id, roles, countries and programmes, signed by the gateway with its own key, for one service, good for one minute.
3. **Services accept only that context and other services' own tokens.** They refuse users' tokens. Only the gateway's key can sign a context, so no other service can speak for a user.
4. **Services still decide.** The gateway lets in anyone who is signed in; whether they may do this, to this record, is the service's rule.
5. **No BFF sessions.** Apps hold their short-lived token in memory and refresh it with the identity provider. Server-side sessions would need a new ADR.

## Consequences

**Easier**

- A leak of the gateway's database or logs gives nobody a way in.
- A context taken from one service opens no other, and lasts a minute.
- Only the gateway needs the identity provider. Changing it, for instance to Cognito, changes one service.
- No cookies, so a foreign page cannot act for a signed-in user (CSRF).

**Harder, and what we must do about it**

- The gateway's signing key can speak for any user. It is held by that one service, and the audit trail names the user it claimed. Rotating it is a runbook (PLAN 5.6).
- The browser holds a token, so a script injected into an app could steal it. The apps need a strict content security policy, tokens in memory only, and the five-minute life (PLAN 1.9).
- A user who loses a role keeps it until their token expires, at most five minutes. Records that matter more, such as approvals, can be stopped with the kill switches.
- Calling a service directly with a user's token no longer works, in development either: go through the gateway.

## Alternatives considered

- **Pass the user's own token on.** Simplest, and no service has to trust the gateway. Rejected because every service then handles a token that is good everywhere.
- **Plain headers such as `X-User-Id`.** Rejected: whoever reaches a service's port could be anyone. It puts the whole defence in the network.
- **BFF: the gateway keeps tokens, the browser has a cookie.** Best against token theft by scripts. Rejected for now: the gateway would hold every user's credentials for hours, and needs session storage and CSRF protection.
- **Token exchange at the identity provider (RFC 8693) for each call.** Rejected: a round trip to Keycloak on every request, and every request fails while it is down.
