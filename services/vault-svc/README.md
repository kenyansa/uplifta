# vault-svc

Keeps beneficiaries' personal data, encrypted, and gives out tokens for it (spec §5.5). Every other service holds only tokens such as `tok_phone_…`, which say nothing and are safe in logs and events. Runs on port 4006, with its own database and role, `vault_svc` (ADR-0001).

```sh
npm run dev -w @uplifta/vault-svc   # needs `npm run infra:up`
npm test -- --project vault-svc     # needs Docker: a real Vault and Postgres
npm run infra:rotate-key            # a new version of the master key
```

| Path                             | Who                          | What                                                         |
| -------------------------------- | ---------------------------- | ------------------------------------------------------------ |
| `POST /tokens`                   | `registry-svc`               | stores up to 20 values of one person, gives a token for each |
| `POST /tokens/lookup`            | `registry-svc`               | the tokens of an equal phone, account or ID number           |
| `POST /tokens/:token/compare`    | `registry-svc`               | how alike a value is to the stored one, from 0 to 100        |
| `POST /tokens/:token/detokenise` | per field, always a `reason` | the value                                                    |
| `/health`, `/ready`, `/metrics`  | anyone inside                | `/ready` fails while Postgres or Vault cannot be used        |

None of it can be reached through the gateway yet. A route for staff must not let the gateway store the answer, as it does for repeated requests.

## Who may read what

| Field           | Services                   | Staff                                       |
| --------------- | -------------------------- | ------------------------------------------- |
| `phone`         | `payout-svc`, `notify-svc` | `verifier`, `risk_analyst`                  |
| `account`       | `payout-svc`               | `risk_analyst`                              |
| `national_id`   |                            | `verifier`, `risk_analyst`                  |
| `full_name`     |                            | `verifier`, `risk_analyst`, `field_officer` |
| `date_of_birth` |                            | `verifier`, `risk_analyst`                  |
| `gps`           |                            | `verifier`, `risk_analyst`, `field_officer` |

`READERS` in `src/fields.ts` is the list. Staff can read only in countries they work in. Every read is on the audit trail before the value leaves (`vault.detokenised`), and if it cannot be, the value does not leave. Someone who asks for a field that is not theirs is audited too (`vault.detokenise_refused`).

`registry-svc` reads nothing. To know whether an ID card or a phone is somebody's, it sends the name it was told, and gets only a score back (`vault.compared` on the audit trail). Names score by Jaro-Winkler, word by word and in any order (`src/names.ts`); everything else is the same or not.

## How a value is stored

1. It is written one way only (`0708 374 149` becomes `+254708374149`), or refused if it is no such value.
2. It is encrypted with a data key made for it alone (AES-256-GCM), bound to its token and country: moved to another row, it does not open.
3. Vault encrypts that data key with the master key, which never leaves Vault. We store the result and forget the data key.
4. Phone, account and ID numbers also get a **blind index**: a keyed hash made by Vault, whose key never leaves it either. Equal values have equal hashes, so duplicates are found without decrypting. Names, birth dates and places have none.

So a copy of the database alone shows nothing, and neither does Vault alone.

The same value gets a new token each time: `lookup` finds the others. `request_id` is the caller's own id: asked again with the same values, `POST /tokens` gives the same tokens; with other values, 422.

## Keys

Vault makes a new version of the master key every 90 days, or at once with `npm run infra:rotate-key`. At its start and every night, `vault-svc` has Vault re-wrap each data key with the newest version (`rewrapKeys`). The data itself is not touched. After that an administrator can raise `min_decryption_version` in Vault to retire the old version. The blind index's key is never rotated, because all hashes would change.

`vault-svc` may use these keys, but not read, change or rotate them (`infra/vault/vault-svc.hcl`). It renews its token every night; unused for 32 days, the token ends, and `npm run infra:up` makes another.

The code: `src/fields.ts` the kinds, how they are written and who may read them; `src/tokens.ts` storing, finding, reading, re-wrapping; `src/envelope.ts` the encryption; `src/keys.ts` the calls to Vault. `scripts/lib/vault.ts` sets Vault up.
