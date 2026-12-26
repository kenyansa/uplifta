# Local infrastructure

Everything Uplifta's services need, in one Docker Compose stack (CLAUDE.md §14.1).

```sh
npm run infra:up      # generate local secrets into .env if missing, start, wait until healthy
npm run infra:check   # prove containers are healthy, DB roles isolated, topics present
npm run infra:down    # stop, keep data
npm run infra:reset   # stop, DELETE all data volumes and audit anchors, start fresh
```

Always go through the npm scripts rather than `docker compose` directly: they create the git-ignored `.env` with random local passwords on first run and pass it to Compose. Existing values in `.env` are never changed, because Postgres keeps the passwords it was first created with. If you edit them, run `infra:reset`.

## Ports

All ports are bound to `127.0.0.1` only. Host ports avoid the usual defaults so this stack can run next to other projects.

| Component               | Host port                       | Notes                                                       |
| ----------------------- | ------------------------------- | ----------------------------------------------------------- |
| Postgres 16             | 55432                           | one database and role per service, see below                |
| Redis                   | 16379                           | password `REDIS_PASSWORD`                                   |
| Redpanda (Kafka API)    | 19092                           | each service signs in as itself, `KAFKA_PASSWORD_<SERVICE>` |
| Redpanda Console        | [18080](http://localhost:18080) | topics, consumer groups, messages                           |
| RabbitMQ (AMQP)         | 5672                            | user `uplifta`, password `RABBITMQ_PASSWORD`                |
| RabbitMQ management     | [15672](http://localhost:15672) | queues and their depth                                      |
| Vault                   | 8200                            | root token `VAULT_ROOT_TOKEN`; see "Vault" below            |
| Keycloak                | [8180](http://localhost:8180)   | admin `admin` / `KEYCLOAK_ADMIN_PASSWORD`; realm `uplifta`  |
| Mailpit                 | [18025](http://localhost:18025) | SMTP on 11025                                               |
| OpenTelemetry Collector | 4317 (gRPC), 4318 (HTTP)        | health on 13133                                             |
| Prometheus              | [9090](http://localhost:9090)   |                                                             |
| Loki                    | 3100                            |                                                             |
| Tempo                   | 3200                            |                                                             |
| Grafana                 | [3300](http://localhost:3300)   | admin `admin` / `GRAFANA_ADMIN_PASSWORD`                    |

Uplifta's own services run on the host, on ports from 4000 up, in the order of `postgres/databases.txt` (`api-gateway` 4000, `donation-svc` 4001, `ledger-svc` 4002, ...).

## Adding a service

```sh
npm run new:service -- ledger-svc
npm run dev -w @uplifta/ledger-svc
```

This creates `services/ledger-svc` from `templates/service` and `grafana/targets/ledger-svc.json`, which Prometheus picks up without a restart. Its logs (Loki, `{service_name="ledger-svc"}`) and traces (Tempo) reach Grafana with no further setup. Only services already in `postgres/databases.txt` can be created. Add new ones at the end of that list: the position sets the port.

## Kafka and RabbitMQ

`infra:up` creates the event topics in `packages/contracts` (CLAUDE.md §12) with 3 partitions each, and `infra:check` fails if one is missing. Nothing creates topics on first use, so a misspelt name fails loudly. A service that consumes events has one dead-letter topic (`dlq.<service>`), shared by all its consumers; `scripts/dead-letters.test.ts` fails if a consumer names one that is not created.

**Who may write and read each topic** is one table, `packages/contracts/src/access.ts` (ADR-0016). A new topic or consumer starts there: what is not in it is refused. `infra:up` makes a Kafka user for each service from it, with its own password (`KAFKA_PASSWORD_<SERVICE>` in `.env`), takes away any other rule, and closes Redpanda and its admin API to whoever does not sign in. `infra:check` asks the running broker whether each service sees its own topics and no others.

In RabbitMQ, `payout-svc` has its own user (`RABBITMQ_PASSWORD_PAYOUT_SVC`) that can touch only names beginning `payout.`. The user `uplifta` is the administrator, for people only.

`rpk` in the container signs in as the administrator by itself: `docker exec uplifta-redpanda-1 rpk topic list`. The web console may read everything and change nothing.

## Databases

`postgres/databases.txt` lists one entry per service (CLAUDE.md §3) plus Keycloak. On first start, `postgres/init/01-service-databases.sh` creates, for each entry, a database and a login role with the same name (`ledger-svc` → `ledger_svc`), with no superuser, database-creation or role-creation rights. `CONNECT` is revoked from `PUBLIC` on every database, including `postgres` and `template1`, so each role can reach only its own (ADR-0001). `infra:check` proves this by trying every role against every database.

An entry marked `+owner` gets a second login role, `<name>_owner`, that owns the database and runs its migrations. The service itself connects as `<name>`, with only the privileges those migrations grant. A table's owner can disable its triggers and grant itself anything, so append-only tables (spec §5.6, §7) are only safe from the service when someone else owns them. `infra:check` proves the service's role owns and can create nothing.

`infra:up` runs the script again on every start, so a new entry or flag reaches an existing volume without a reset. Existing passwords and data are left alone.

Locally the services share one Postgres instance; on AWS the `demo` profile does the same and the `production-shape` profile uses RDS (§14.2).

## Vault

Vault holds the keys that beneficiaries' data is encrypted with (`services/vault-svc/README.md`), in its own volume (D25). The first `infra:up` sets it up and writes `VAULT_UNSEAL_KEY`, `VAULT_ROOT_TOKEN` and `vault-svc`'s own token to `.env`.

**Keep `.env`.** Without the unseal key, nothing in that volume can be opened again, and only `infra:reset` helps.

Vault starts sealed, and `infra:up` unseals it. If Docker or the machine restarted, run `infra:up` again: until then `vault-svc` is not ready and `infra:check` fails. One unseal key next to the data suits a laptop; a real deployment would use a KMS key (§14.2).

## Signing in (Keycloak)

`infra:up` loads `keycloak/uplifta-realm.json`: the roles of spec §5.4, the sign-in rules, the three web apps and one test user per role. Staff must give a one-time code as well as a password. User names are the roles with dashes (`finance-maker`, `field-officer`, `donor`, ...), and `finance-approver-2` for large payout batches, which need two approvers; all share `DEMO_USER_PASSWORD`, and all staff `DEMO_USER_OTP_SECRET`, both generated into `.env`.

```sh
npm run -s token -- auditor   # sign in and print an access token, to call the gateway by hand
npm run -s token -- code      # the one-time code of the moment, to sign in with a browser
```

A code works once, so a second sign-in as the same user within 30 seconds waits for the next one.

Field officers and verifiers of the demo work in Kenya, the programme manager in Kenya and Uganda, everyone else everywhere. Only an administrator can change a user's countries and programmes.

Keycloak cannot update sign-in rules from a file, so when the file changes, `infra:up` deletes the realm and loads it again. If the realm has users that are not in the file, it is left alone and `infra:up` says so.

`infra:up` also gives each service a key to sign its calls to other services with (`packages/auth/README.md`).

## Memory

Measured at rest: about 1.6 GB of RAM for the whole stack, and every container has a memory limit. A WSL VM capped at 4 GB was not enough (with other things running it swapped heavily and health checks timed out); with **8 GB** for WSL, `infra:reset` from empty volumes takes about 5 minutes and every check passes. Set this in `%UserProfile%\.wslconfig` (`memory=8GB` under `[wsl2]`), then run `wsl --shutdown` from Windows.

## Health checks

Most containers have a Docker health check. Loki, Tempo and the OpenTelemetry Collector ship without a shell, so `infra:check` probes their ready endpoints from the host instead. `infra:check` fails for any container that has neither, so a new container cannot be added unchecked.
