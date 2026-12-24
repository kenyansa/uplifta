# AWS `demo` profile

Uplifta on AWS for close to nothing (§14.2, D12): the web apps are always up, and one instance runs the whole backend while somebody shows the demo. Sandboxes and simulators only, as everywhere.

**Written and checked, never applied.** Still missing for a working demo (PLAN 5.2): the services' images and a Compose file for the instance, Caddy's configuration, audit anchors in S3, and `npm run aws:up` / `aws:down`. Until then an apply gives three apps that say the demo is asleep.

```
browser ── CloudFront ──┬── S3: Connect, Admin, Field (or the "asleep" page)
                        └── /api and sign-in ── VPC origin ── instance: Caddy ── gateway, Keycloak
```

| File                                | What                                                                                                                 |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `web.tf`, `edge/`, `pages/`         | Three apps and sign-in on CloudFront ([ADR-0015](../../../docs/adr/0015-cloudfront-reaches-the-demo-from-inside.md)) |
| `instance.tf`, `first-boot.sh`      | The instance and what it may do                                                                                      |
| `network.tf`                        | One public subnet. Only CloudFront gets in; no SSH                                                                   |
| `keys.tf`                           | One KMS key, and the settings the instance reads from SSM                                                            |
| `anchors.tf`                        | Audit anchors, which nobody can delete early                                                                         |
| `keeper.tf`, `keeper/`, `budget.tf` | What limits the cost                                                                                                 |

## What limits the cost

- **The keeper** looks every 10 minutes and stops the instance after 4 hours (`max_hours`). It also shows the "asleep" page whenever the instance stops, whoever stopped it.
- **The instance turns itself off** 10 minutes later, should the keeper fail.
- **AWS emails you at $5 and at $10** in a month. The sum leaves credits out, so the emails come also while credits pay.
- `scripts/aws-demo.test.ts` fails if a load balancer, NAT gateway, fixed address or managed service is added.

While stopped, the disk (30 GB) and the KMS key still cost about $3 to $4 a month.

## Check it, without an AWS account

```sh
cd infra/aws/demo
terraform init -backend=false
terraform validate
terraform test          # against a made-up AWS
```

CI does the same.

## Apply it

Only the owner, and only after reading the plan:

```sh
cp demo.tfvars.example demo.auto.tfvars   # your email address
terraform init
terraform plan -out demo.plan
terraform apply demo.plan
```

- **The state is a file on your machine**, git-ignored: keep it, or Terraform forgets what it made. It holds no secrets.
- **The anchors' bucket cannot be destroyed** until its newest anchor is 30 days old (`anchor_retention_days`).
- **A changed image or `first-boot.sh` is not taken up by itself**, because a new instance means a new, empty disk: `terraform apply -replace=aws_instance.stack`.
