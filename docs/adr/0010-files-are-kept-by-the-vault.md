# ADR-0010: Keep beneficiaries' files in the vault, encrypted in its own database

- **Status:** Accepted
- **Date:** 2026-12-21
- **Spec:** CLAUDE.md §5.5, §9.3, §9.4 (D31)

## Context

Uplifta Field takes photos of people and their homes, consent signatures and voice recordings (KYB-2), and whole records that wait for a person: those of a revoked phone, and changes that clash with others (§9.3). All of them are personal data. So far `vault-svc` took short texts only, of at most 200 characters, and `registry-svc` kept a hash of each consent's evidence. The file itself stayed on the phone.

Each file is small. Photos are made at most 1,280 pixels long and come to 100 to 300 KB, a signature is a few KB and a recording a few hundred. A programme of 10,000 families brings perhaps 5 GB. They come over slow networks that drop, so they have to arrive in parts and resume.

Somebody who photographs the same person or house for several "families" can only be found by comparing photos (§9.4). A photo is personal, and so is anything that can tell one photo from another.

## Decision

1. **`vault-svc` keeps the files**, as it keeps values: each with a data key of its own, wrapped by Vault, bound to its token and country. Other services get a token such as `tok_file_…`.
2. **In its own Postgres**, in parts of at most 256 KB, each encrypted on its own. No other storage is added. On AWS the same interface can later write the parts to S3 instead.
3. **Files arrive in parts and are put together by the vault.** The caller says how big the file is and its SHA-256 first. Parts can come in any order and more than once. A file is ready only when the parts add up to that hash; until then it cannot be used.
4. **Only `registry-svc` stores files**, for the phone that sent them, as for values. Nobody outside reads a file yet. `registry-svc` may read records back, to apply one that a person released and to give an officer's own records to another of their phones, and each read is audited.
5. **Photos are compared inside the vault.** When a photo is complete, `vault-svc` decodes it in memory and keeps a 64-bit difference hash. `registry-svc` asks which other photos of the country look alike, and gets tokens back, never a hash or an image. Every question is audited.

## Consequences

**Easier**

- §5.5 holds for files too: no other service holds personal data, a copy of a database shows nothing, and every read is on the audit trail.
- Nothing new runs locally, and backups of the vault's database include the files.
- A consent's evidence can now be shown to a person who has to judge it (from PLAN 3.8).

**Harder, and what we must do about it**

- The vault's database grows by gigabytes per programme, and Postgres is not made for that. On AWS the parts should go to S3, with the same encryption. The interface keeps that open.
- Decoding images is new attack surface in the service that holds the keys. The decoder is pure JavaScript, has limits on size and memory, and runs only on complete files whose size was declared beforehand.
- A difference hash finds the same photo, also made smaller or slightly cropped. It does not find another photo of the same face. That needs biometrics, which are out of scope (§19).
- Whoever is allowed to read files will need its own rules per kind, as values have: in 3.8 for staff.

## Alternatives considered

- **MinIO beside the vault, with the same encryption.** It would match S3 from the start, but adds a container and memory to a local stack that is already at 8 GB, and the files are few. Rejected for now; the interface allows it later.
- **`registry-svc` keeps the files, encrypted with a key of its own.** Simpler, but the registry would then hold personal data, against §5.5 and the rule that other services hold tokens only. Rejected.
- **Photos hashed on the phone.** The phone is the one thing a dishonest officer controls, so the hash could be anything. Rejected.
