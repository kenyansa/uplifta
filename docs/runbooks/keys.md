# Keys and passwords: how to change each

Which can be changed, how, and which must never be. For the local stack; on AWS's `demo` profile the same `.env` is on the instance, in `/opt/uplifta`.

> [!CAUTION]
> **Copy `.env` somewhere safe before you start.** Some keys in it cannot be made again, and what they encrypted would be lost. Never paste a key into a chat, an issue or a commit.

| What                                              | Can it change? | How                                    |
| ------------------------------------------------- | -------------- | -------------------------------------- |
| Vault's master key, `pii`                         | Yes, by itself | [Below](#vaults-master-key)            |
| `VAULT_TOKEN_VAULT_SVC`                           | Yes            | [Below](#vault-svcs-token)             |
| `SERVICE_PRIVATE_KEY_*`                           | Yes            | [Below](#a-services-signing-key)       |
| `KAFKA_*`, `RABBITMQ_PASSWORD_PAYOUT_SVC`         | Yes            | [Below](#a-kafka-or-rabbitmq-password) |
| `PG_PASSWORD_*`                                   | Yes, by hand   | [Below](#a-database-password)          |
| Sandbox keys: PayPal, Daraja, MTN, Vodacom, SMS   | Yes            | [Below](#a-sandbox-key)                |
| An agent's signing key                            | By a new agent | [Below](#an-agents-key)                |
| **`SIGNIN_SEALING_KEY`, `DONATION_SEALING_KEY`**  | **No**         | [Below](#what-must-not-change)         |
| **`VAULT_UNSEAL_KEY`**, and the blind index's key | **No**         | [Below](#what-must-not-change)         |

## Vault's master key

It encrypts the key of every single value and file in `vault-svc`. Vault makes a new version every 90 days by itself. Do it by hand if somebody may have had access to Vault, or before showing that it works:

```sh
npm run infra:rotate-key     # says which version it is at now
```

1. `vault-svc` has Vault wrap all its data keys anew when it starts, and every night. To have it now, restart `vault-svc`.
2. Its log says "data keys wrapped with Vault's newest key", with how many. The audit trail has `vault.keys_rewrapped`.
3. See that none is left. In `vault_svc`'s database, both should be one version, the newest:

   ```sql
   SELECT key_version, count(*) FROM tokens GROUP BY 1;
   SELECT key_version, count(*) FROM files GROUP BY 1;
   ```

4. **Only then**, and only if the old key may be known to somebody: raise `min_decryption_version` of `transit/keys/pii` in Vault, with its root token. From then on the old versions open nothing. Do it too early and what was not wrapped anew cannot be read until it is set back.

The values themselves are not encrypted again. Somebody who had both an old copy of the database and access to Vault can still open that copy, until step 4.

## vault-svc's token

It is renewed every night, and ends by itself after 32 days unused.

1. Empty `VAULT_TOKEN_VAULT_SVC` in `.env`, and keep the old value at hand.
2. `npm run infra:up` makes another.
3. Restart `vault-svc`.
4. If the old one may be known to somebody, revoke it in Vault: it stays good for up to 32 days otherwise.

## A service's signing key

Each service signs its calls to others with it. The others know the public half from `SERVICE_PUBLIC_KEYS`.

1. Empty `SERVICE_PRIVATE_KEY_<SERVICE>` in `.env`.
2. `npm run infra:up` makes a new one, and works out `SERVICE_PUBLIC_KEYS`.
3. **Restart all services**, not only this one: they read the public keys when they start, and refuse the new key until then.

Until all have restarted, calls are refused with 401. Payouts wait and nothing is lost, but do it between batches. The gateway's key signs for every user, so if that one may be known to somebody, stop everything first.

## A Kafka or RabbitMQ password

1. Empty it in `.env`: `KAFKA_PASSWORD_<SERVICE>`, or `RABBITMQ_PASSWORD_PAYOUT_SVC`.
2. `npm run infra:up` makes another and sets it in the broker.
3. Restart the service. Its events wait in its outbox meanwhile.

**Not `KAFKA_ADMIN_PASSWORD`:** `infra:up` signs in with it, so it cannot set a new one while it knows only that. The passwords of Redis, Grafana, Keycloak's administrator and RabbitMQ's `uplifta` are not changed by `infra:up` either.

## A database password

`infra:up` makes missing roles but **never changes the password of one that exists**. So the database is first, `.env` second:

1. `docker compose --env-file .env -f infra/docker-compose.yml exec postgres psql -U postgres`
2. `\password ledger_svc` asks for the new one, and does not write it into a log. Use letters and digits.
3. Put the same into `PG_PASSWORD_LEDGER_SVC` in `.env`.
4. Restart the service.

`ledger-svc` and `audit-svc` have a second role, `…_owner`, for their migrations.

## A sandbox key

1. Make a new one at the provider: [sandboxes.md](../sandboxes.md) says where.
2. Put it into `.env`, then `npm run sandbox:check`. It never prints a key.
3. Restart `donation-svc`, `payout-svc` or `notify-svc`.
4. Only then revoke the old one at the provider.

**Keep `MTN_MOMO_API_USER`** while MTN payments are open: MTN shows a payment only to the user who made it, so their outcome could never be asked.

## An agent's key

We have only the public half. If an agent's key is lost or stolen:

1. A risk analyst suspends the agent (`POST /api/agents/:id/decisions`). Its signatures are refused from then on.
2. Look at the numbers it registered since the key was lost. Hold anybody whose number is in doubt.
3. A new agent is proposed with the new key, and a risk analyst approves it.

## What must not change

| What                   | Why not                                                                                                                                                                                                         |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SIGNIN_SEALING_KEY`   | Donors' email addresses are encrypted with it, and nothing encrypts them again. With another, they cannot be read                                                                                               |
| `DONATION_SEALING_KEY` | The same for receipts' addresses. It also makes the fingerprints of cards: with another, every card looks new to `risk-svc`                                                                                     |
| `VAULT_UNSEAL_KEY`     | It opens Vault, and Vault has to be told of a new one (its "rekey"), for which we have no command. Replaced in `.env` alone, Vault does not open and **all beneficiary data is lost** until the old one is back |
| The blind index's key  | It never leaves Vault. With another, the same phone number would get another hash, and no duplicate would be found                                                                                              |

If one of these may be known to somebody, that is an incident, not a rotation: stop the services, and plan how to encrypt everything anew before anything is changed.
