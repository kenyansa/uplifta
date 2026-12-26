# The AWS `production-shape` profile

What a real organisation would run (CLAUDE.md §14.2), as Terraform. **It has never been planned or applied: we have no AWS account.** What is checked is that it is valid, that it holds together against a made-up AWS, and that it agrees with our code. The profile that is really used is [`demo`](../demo/README.md).

**Do not apply it to try something out.** It bills by the hour from the first minute, for three NAT gateways, RDS, MSK, Amazon MQ, ElastiCache and a private certificate authority, and its audit anchors cannot be deleted for years.

## What is where

| File          | What                                                                                                  |
| ------------- | ----------------------------------------------------------------------------------------------------- |
| `services.tf` | Each service: whom it calls, its settings, which secrets it reads, how many run                       |
| `ecs.tf`      | The services on Fargate, a trace collector (ADOT) beside each, and TLS between them (Service Connect) |
| `access.tf`   | Two IAM roles for each service, the KMS keys, and the secrets, which are empty                        |
| `data.tf`     | RDS, MSK Serverless, Amazon MQ, ElastiCache, and the audit anchors in S3                              |
| `network.tf`  | Three zones; each port is opened to the services that use it, by name                                 |
| `edge.tf`     | CloudFront, the three apps, and a load balancer that only CloudFront reaches, as in ADR-0015          |
| `staff.tf`    | Cognito for staff, with a second factor always. Donors still sign in by link                          |

- **Kafka's rights** are IAM policies made from the table in `packages/contracts` (ADR-0016). After changing it, run `npm run aws:kafka-access`; a test fails until you do.
- **No secret is in Terraform's state**, with one exception: Amazon MQ takes its first password no other way. Change it in RabbitMQ right after the first apply. Terraform does not look at it again.

## What is still missing

Before this could run:

1. **vault-svc cannot use KMS.** It knows only HashiCorp's Vault, and so does not start here. The keys and its rights to them are ready; the code needs a second implementation of `Keys` (`services/vault-svc/src/keys.ts`).
2. **The gateway cannot read Cognito's tokens.** It wants `typ: at+jwt`, an audience, roles, countries and programmes, and `amr` as proof of the second factor. Cognito's access tokens come without them, and Admin and the field app expect Keycloak's addresses. This needs a decision of its own.
3. **Nothing sets it up.** A task that runs once has to make the databases and roles, the Kafka topics (`ALL_TOPICS`) and `payout-svc`'s user in RabbitMQ, as `infra:up` does locally, and fill the secrets.
4. **The image lacks Amazon's certificates for RDS.** `DATABASE_URL` should say `sslmode=verify-full`, for which Node has to know them (`NODE_EXTRA_CA_CERTS`).
5. **One step is not encrypted:** from the load balancer to the gateway, inside our network. The gateway speaks only HTTP.
6. **Emails need an SMTP service** and its address in `notify-svc`'s secret, and metrics go nowhere yet: Prometheus's alerts (§13.1) have no home here.
7. **Only the gateway and payout-svc run twice.** The others are likely safe in several copies, but no test says so.

## Check it

```sh
cd infra/aws/production-shape
terraform init -backend=false
terraform validate
terraform test          # against a made-up AWS
```

CI does the same. `npx vitest run scripts/aws-production.test.ts` holds it against the code.
