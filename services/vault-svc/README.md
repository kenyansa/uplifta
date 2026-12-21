# vault-svc

Keeps beneficiaries' personal data, encrypted, and gives out tokens for it (spec §5.5). Every other service holds only tokens such as `tok_phone_…`, which say nothing and are safe in logs and events. Runs on port 4006, with its own database and role, `vault_svc` (ADR-0001).

```sh
npm run dev -w @uplifta/vault-svc   # needs `npm run infra:up`
npm test -- --project vault-svc     # needs Docker: a real Vault and Postgres
npm run infra:rotate-key            # a new version of the master key
```

| Path                               | Who                                                                                                       | What                                                                      |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `POST /tokens`                     | `registry-svc`                                                                                            | stores up to 20 values of one person, gives a token for each              |
| `POST /tokens/lookup`              | `registry-svc`                                                                                            | the tokens of an equal phone, account or ID number                        |
| `POST /tokens/:token/compare`      | `registry-svc`                                                                                            | how alike a value is to the stored one, from 0 to 100                     |
| `POST /tokens/:token/equal`        | `registry-svc`                                                                                            | the other tokens of the same phone, account or ID number                  |
| `POST /places/same`                | `registry-svc`                                                                                            | which of these places are exactly the same point                          |
| `POST /people/similar`             | `registry-svc`                                                                                            | who may be the same person as somebody stored here, by token and score    |
| `POST /tokens/:token/detokenise`   | per field, always a `reason`                                                                              | the value                                                                 |
| `POST /files`, `GET /files/:token` | `registry-svc`                                                                                            | announces a file by its size and SHA-256, or says which parts are missing |
| `PUT /files/:token/parts/:n`       | `registry-svc`                                                                                            | one part of 256 KB, as base64; the last one completes the file            |
| `POST /files/:token/read`          | `registry-svc` records; `verifier`, `risk_analyst` photos and evidence where they work; always a `reason` | the file                                                                  |
| `POST /photos/same`                | `registry-svc`                                                                                            | which other photos of the country are this one, by token                  |
| `/health`, `/ready`, `/metrics`    | anyone inside                                                                                             | `/ready` fails while Postgres or Vault cannot be used                     |

Staff reach `POST /tokens/:token/detokenise` and `POST /files/:token/read` through the gateway, on routes that keep nothing of the request or the answer (ADR-0011). Everything else is for services.

## Who may read what

| Field           | Services                   | Staff                                       |
| --------------- | -------------------------- | ------------------------------------------- |
| `phone`         | `payout-svc`, `notify-svc` | `verifier`, `risk_analyst`                  |
| `account`       | `payout-svc`               | `risk_analyst`                              |
| `national_id`   |                            | `verifier`, `risk_analyst`                  |
| `full_name`     |                            | `verifier`, `risk_analyst`, `field_officer` |
| `date_of_birth` |                            | `verifier`, `risk_analyst`                  |
| `gps`           |                            | `verifier`, `risk_analyst`, `field_officer` |
| `grievance`     |                            | `verifier`, `risk_analyst`                  |
| `allegation`    |                            | `integrity_officer`                         |

`READERS` in `src/fields.ts` is the list. Staff can read only in countries they work in. Every read is on the audit trail before the value leaves (`vault.detokenised`), and if it cannot be, the value does not leave. Someone who asks for a field that is not theirs is audited too (`vault.detokenise_refused`).

`registry-svc` reads nothing. To know whether an ID card or a phone is somebody's, it sends the name it was told, and gets only a score back (`vault.compared` on the audit trail). Names score by Jaro-Winkler, word by word and in any order (`src/names.ts`); everything else is the same or not. Somebody's own words in a grievance or an allegation (§9.2 KYB-7), up to 480 characters, are never compared or looked up: a score would let them be guessed. Only integrity officers read allegations, admins included (D41).

## How a value is stored

1. It is written one way only (`0708 374 149` becomes `+254708374149`), or refused if it is no such value.
2. It is encrypted with a data key made for it alone (AES-256-GCM), bound to its token and country: moved to another row, it does not open.
3. Vault encrypts that data key with the master key, which never leaves Vault. We store the result and forget the data key.
4. Phone, account and ID numbers also get a **blind index**: a keyed hash made by Vault, whose key never leaves it either. Equal values have equal hashes, so duplicates are found without decrypting. Names, birth dates and places have none.
5. Somebody's name and birth date together get rows in the **person index**, described next.

So a copy of the database alone shows nothing, and neither does Vault alone.

## How similar people are found

Why it is like this: [ADR-0009](../../docs/adr/0009-similar-people-are-found-in-the-vault.md).

1. `registry-svc` gives the token of somebody's name, and those of their neighbours. It cannot give a name, so nobody can try names out.
2. **Lookup keys** find others in the same country (`keysOf` in `src/alike.ts`): how a name sounds with the birth date, or how two names sound with the birth year. Never a name alone.
3. Vault makes a **secret** from each key. The nth person under it is the row `HMAC(secret, n)`, so no two rows are equal and there is nothing to count. Whose row it is, is encrypted with the same secret. The secret is never stored.
4. Those found are opened in memory and scored: 70% name, 30% birth date. From 75 they are given back, as tokens and scores.

Comparing and searching is limited to 1,200 questions a minute, and every one is audited (`vault.similar_searched`, `vault.equal_searched`). `test/alike.test.ts` measures how well it works and prints it:

| 240 duplicates among 1,000 made-up people | Right, of those found | Found |
| ----------------------------------------- | --------------------- | ----- |
| By place alone                            | 96.0%                 | 50.0% |
| By place and lookups                      | 90.8%                 | 94.2% |
| Of these, scored 90 and more              | 99.6%                 | 94.2% |

Half of the duplicates live elsewhere. The ones missed have two letters wrong, one in the first name and one in the last, and live elsewhere. The people, names and mistakes are ours, so this says how the method behaves, not how well it would do in a real country.

The same value gets a new token each time: `lookup` finds the others. `request_id` is the caller's own id: asked again with the same values, `POST /tokens` gives the same tokens; with other values, 422.

## Files

Why it is like this: [ADR-0010](../../docs/adr/0010-files-are-kept-by-the-vault.md).

| Kind               | Types                                   | At most | Read by        |
| ------------------ | --------------------------------------- | ------- | -------------- |
| `photo`            | JPEG                                    | 2 MB    | nobody yet     |
| `consent_evidence` | PNG, JPEG, WebM, Ogg or MP4 sound       | 5 MB    | nobody yet     |
| `record`           | JSON: a record from a phone, as it came | 64 KB   | `registry-svc` |

1. A file is announced first, with its kind, size and SHA-256. The same `request_id` again gives the same token and says which parts are still missing, so a phone can carry on where it was cut off.
2. Each part of 256 KB is encrypted on its own with the file's data key, bound to the token, the country and its number. That key is wrapped by Vault, like a value's.
3. When the last part comes, the parts are put together in memory and compared with the hash. If they differ, all parts are thrown away (`file_does_not_match`), because which one was wrong cannot be told.
4. **A photo** is decoded then, at most 4 megapixels and 64 MB of memory, and gets a 64-bit difference hash (`src/photos.ts`). It stays here. `POST /photos/same` gives the tokens of photos in the same country that differ by 8 bits or fewer: the same photo, made smaller or saved again. Different photos differ by 20 and more. It is limited like comparisons, and audited (`vault.photos_compared`). It does not find another photo of the same face.
5. Only complete files can be read or compared. Each read is on the audit trail before the file leaves (`vault.file_read`), as is a refusal.

## Keys

Vault makes a new version of the master key every 90 days, or at once with `npm run infra:rotate-key`. At its start and every night, `vault-svc` has Vault re-wrap each data key with the newest version (`rewrapKeys`, `rewrapFileKeys`). The data itself is not touched. After that an administrator can raise `min_decryption_version` in Vault to retire the old version. The blind index's key is never rotated, because all hashes would change.

`vault-svc` may use these keys, but not read, change or rotate them (`infra/vault/vault-svc.hcl`). It renews its token every night; unused for 32 days, the token ends, and `npm run infra:up` makes another.

The code: `src/fields.ts` the kinds, how they are written and who may read them; `src/tokens.ts` storing, finding, reading, re-wrapping; `src/envelope.ts` the encryption; `src/keys.ts` the calls to Vault; `src/alike.ts` when two people are alike, `src/similar.ts` finding them, `src/guard.ts` the limit, `src/files.ts` files and `src/photos.ts` their hash. `scripts/lib/vault.ts` sets Vault up.
