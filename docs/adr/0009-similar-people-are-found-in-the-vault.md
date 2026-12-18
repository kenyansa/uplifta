# ADR-0009: Find similar people inside the vault, by place and by keyed lookups

- **Status:** Accepted
- **Date:** 2026-12-18
- **Spec:** CLAUDE.md §5.5, §9.2 KYB-5 (D30)

## Context

One person enrolled twice is paid twice. Equal ID and phone numbers are found by the blind index, but people who try it use another ID, another phone and another spelling of their name. So names have to be compared by likeness.

The spec asked for `pg_trgm`, which needs readable names in Postgres. Names are encrypted, and only `vault-svc` can open them (§5.5). Opening everybody's name for each enrollment would work, and gets slower with every person.

A keyed hash of a name is no way out by itself. There are few names, and some are very common. Whoever has a copy of the database could count equal hashes and guess the commonest, or see which people share a name.

## Decision

1. **Candidates come from two places.** `registry-svc` names those enrolled in the same or a neighbouring H3 cell. `vault-svc` adds those in the same country who share a **lookup key**.
2. **A lookup key is never a name alone.** It is how one name sounds with a full birth date, or how two names sound with a birth year. Searches also try the year before and after, and day and month swapped.
3. **Nothing equal is stored.** Vault's HMAC of a key gives a secret, which is never stored. The n-th person under it is the row `HMAC(secret, n)`. All rows look random and differ, so there is nothing to count.
4. **Rows do not say whose they are.** The person is encrypted with another key derived from the same secret. The table has no times and no references.
5. **Comparing happens in memory in `vault-svc`**: names by Jaro-Winkler, birth dates by how far apart they are. Candidates below 75 of 100 are not mentioned.
6. **`registry-svc` can only ask about somebody already stored,** by token. The name and birth date must have come in one request, so they cannot be mixed to try things out. Comparisons and searches are limited to 1,200 a minute, and each is audited.
7. **People decide.** From 90 somebody is flagged at once; from 75 they cannot be verified until a person has looked. Nobody is ever merged or rejected by a score.

## Consequences

**Easier**

- Somebody who enrolls far away under another ID and phone is found, if name and birth date are similar.
- A stolen database shows neither names nor who shares one. Asking is only possible while one can use Vault's key.
- §5.5 stays as it is: no service reads more than before.

**Harder, and what we must do about it**

- Who changes both their name and their birth date, and enrolls elsewhere, is not found. A photo would find them (out of scope, §19).
- `vault-svc` opens names and birth dates for each search. They are never logged or kept, but a compromised `vault-svc` can read them, as it always could.
- Rows written in one transaction can be told from Postgres's files, though not from a query's content. Those stored before there was an index are added in random order. Hiding this fully would need an index service of its own.
- The index key is never rotated, like that of the blind index: all rows would change. If it leaks, the index has to be emptied and built again.
- More than 1,024 people under one key are not all looked at; the answer then says that it is not complete.
- Changing how names sound means building the index again.

## Alternatives considered

- **`pg_trgm` on readable names,** in the registry or in the vault. Rejected: a copy of that database is a list of people who receive cash.
- **`pg_trgm` inside `vault-svc` on decrypted names in a temporary table.** Rejected: names would reach Postgres's memory and possibly its disk, and all of them would have to be opened for each search.
- **Keyed hashes of each name's trigrams.** Rejected: equal trigrams of many people can be counted, which gives common names away.
- **Place alone.** Rejected by the project owner: somebody who enrolls in two districts would never be found.
