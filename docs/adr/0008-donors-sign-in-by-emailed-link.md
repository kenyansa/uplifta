# ADR-0008: Sign donors in by an emailed link, from a service of our own

- **Status:** Accepted
- **Date:** 2026-12-16
- **Spec:** CLAUDE.md §3 (D24), §5.4, PLAN 1.9. Adds to ADR-0001 (a thirteenth service) and to ADR-0006 (point 5: donors now have a session).

## Context

Donors come a few times a year, so a password is one more thing to forget. PLAN 1.9 asks for sign-in by an emailed link. Keycloak 26.8 cannot send one: it has passwords, codes from an app and passkeys. Without sign-in a donor has no giving history, no monthly gift and no refund request.

## Decision

1. **`signin-svc` signs donors in, and only donors.** It has its own key. The gateway takes tokens signed with it, and makes every one of them a donor with no other role, whatever the token says. Staff sign in with Keycloak, as before.
2. **A link works once, for 15 minutes.** It holds 256 random bits; we store their hash. The secret is in the part after `#`, which browsers never send to a server, so it is in no log. Opening the page does not use the link up, a click does: mail scanners open links.
3. **The first sign-in makes the account.** Asking for a link always gets the same answer, so nobody learns who is a donor.
4. **A session is a cookie the page cannot read** (`HttpOnly`, `Secure`, `SameSite=Strict`, and only sent to the sign-in routes). It lasts 30 days and is renewed at each use. One that was already renewed and comes back later was copied: that ends the session. The database holds only hashes.
5. **The page gets a five-minute token, in memory only,** and asks for the next one with the cookie. The gateway stores neither: it passes the cookie on at the sign-in routes, and there only for calls from the web apps' own pages.
6. **The website and the API share one origin** (`/api`), so the cookie belongs to one site and the security policy can name `'self'`.
7. **Email addresses are encrypted where they are stored:** in `signin-svc` for accounts, in `donation-svc` for receipts. They are in no event and no log. `notify-svc` keeps none; it asks for one when it sends.

## Consequences

**Easier**

- No passwords of donors to lose.
- A leak of `signin-svc`'s database opens no session. Its key, if stolen, opens donors' accounts but nothing of staff.
- It does not depend on Keycloak, so it works the same on AWS.

**Harder, and what we must do about it**

- We own security code. It is small, and its tests try to break each rule above.
- Whoever reads a donor's mail can sign in as them. What they could do is limited: refunds go back only to the card that paid, and no card details are shown.
- Anyone can make us send an email to any address. Limits: five links an hour to one address, and a limit per caller at the gateway.
- Gifts made as a guest are not added to an account with the same address.

## Alternatives considered

- **A community extension for Keycloak.** Less code of ours. Rejected: third-party code inside the system that also signs in finance staff.
- **An emailed code to type in.** Rejected for now: six digits can be guessed and are easily given away to a fake page. It would suit a person who reads mail on another device.
- **Passkeys.** The strongest, and Keycloak has them. Rejected as the only way in: a lost phone needs another way, which would be email again.
- **Tokens in the browser's storage instead of a cookie.** Rejected: any script injected into the page could copy them for later.
