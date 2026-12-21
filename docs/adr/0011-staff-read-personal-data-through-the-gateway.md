# ADR-0011: Let staff read personal data through the gateway, which keeps no copy

- **Status:** Accepted
- **Date:** 2026-12-21
- **Spec:** CLAUDE.md §5.2, §5.5, §11.4, §9.2 (D33, D34)

## Context

The Registry and Verify modules of Uplifta Admin (PLAN 3.8) show people masked by default, and a member of staff may reveal a field, with a reason, for their work: a verifier checking an ID, a risk analyst comparing two people who may be one (§11.4). `vault-svc` already detokenises for staff, by field and country, and audits every read before the value leaves (`READERS` in `services/vault-svc/src/fields.ts`). Nothing reaches it from outside yet.

The gateway stores, for every POST, a hash of the request and the answer, so that a repeated `Idempotency-Key` gets the same answer (§5.2). For a reveal that answer is a name or an ID number, which would then lie in the gateway's database. A search by national ID has the same problem in another way: the request holds nothing but the number, and a hash of nine digits is found again by trying them all.

Duplicate review and consent checks also need the photo and the consent evidence, which nobody outside the vault may read (ADR-0010).

## Decision

1. **Reads of personal data go from the gateway straight to `vault-svc`.** `registry-svc` never sees the value, as it never did (D29, D30).
2. **The gateway keeps nothing of them.** Such a route is marked `secret`: it takes no `Idempotency-Key`, nothing of the request or the answer is stored, and the answer carries `cache-control: no-store`. As for signing in, the service makes repeats harmless: a read changes nothing but the audit trail, and a read twice is audited twice, which is true.
3. **Files are read the same way.** Verifiers and risk analysts may view a photo or consent evidence of a person in a country they work in, with a reason. Each read is audited before the file leaves.
4. **Search takes an exact national ID or phone number**, as a `secret` route of `registry-svc`. The registry asks the vault's blind index for the tokens of that value, finds whom they belong to among the people the caller may see, and audits the search without the value. Names are never searched, and are shown only on reveal (D34).

## Consequences

**Easier**

- §5.5 holds: the value is decrypted by the vault, for one person, for a reason, on the trail; it is stored nowhere on its way.
- The rules of who may read which field stay in one place, the vault.

**Harder, and what we must do about it**

- A `secret` route has no replay. A double click reads twice; the pages send one request at a time.
- The browser holds the value while the page is open. Pages keep it in memory only, never in storage, and drop it when the person leaves the page.
- Every new `secret` route weakens §5.2 a little. Only reads may be `secret`; a gateway test says which routes are.

## Alternatives considered

- **Reads through `registry-svc`.** One path for the admin app, but the registry would carry names and IDs, against D29 and D30. Rejected.
- **The gateway stores the request and the answer encrypted.** Keeps replay, but puts a second encrypted copy of personal data in a service built to know nothing of it. Rejected.
- **Search by name too**, through the vault's keyed name-sound lookup. More useful at a help desk, but it widens what the vault answers to staff from "this exact value" to "people like this". Not now.
