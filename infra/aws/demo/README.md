# AWS `demo` profile

Uplifta on AWS for close to nothing (§14.2, D12): the web apps are always up, and one instance runs the whole backend while somebody shows the demo. Sandboxes and simulators only, as everywhere.

**Written and checked, never applied.** Whether AWS takes all of it is known only after the first `terraform apply` (PLAN 5.2).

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
| `images.tf`                         | Where our own images are kept                                                                                        |
| `deploy.tf`                         | What GitHub Actions may do here                                                                                      |
| `stack/`                            | What runs on the instance: one image for our services, Compose, Caddy, `start.sh`                                    |

## Use it

You need Terraform for the first step only, Docker for `aws:deploy`, and your own AWS credentials in the environment or in `~/.aws`. Another region than `eu-west-1`: set `AWS_REGION`.

```sh
npm run aws:secrets   # once, and when a key changes: sandbox keys from .env, encrypted
npm run aws:deploy    # builds the current commit; uploads images and web apps
npm run aws:update    # if the instance runs, gives it that release; never starts it
npm run aws:up        # starts the instance, waits until all is ready, wakes the apps
npm run aws:down      # stops it
npm run aws:status
```

- **The first `aws:up` also seeds the demo.** Later ones keep the data: it is on the instance's disk.
- **Sign in** to Admin as on your machine: a role, `DEMO_USER_PASSWORD`, and the code of `npm run -s token -- code`. `aws:secrets` copies both. All other passwords are made on the instance and stay there.
- **Emails and SMS end in Mailpit** on the instance, donors' sign-in links too. With the AWS command line and its Session Manager plugin, this opens it on <http://localhost:18025>:

  ```sh
  aws ssm start-session --target <instance id> --document-name AWS-StartPortForwardingSession \
    --parameters portNumber=18025,localPortNumber=18025
  ```

- **Logs** of our services: CloudWatch, `/uplifta/demo/stack`, for 7 days. Grafana and the rest of the observability stack are left out: 8 GB is not enough for them as well.

### How the instance starts

`aws:up` sends `stack/start.sh` through Session Manager, so it is always the one in your checkout. It takes the release and its settings, runs the same `infra:up` as on a developer's machine, then starts our services. They share the host's network and listen on 127.0.0.1 only; each gets its own secrets and nobody else's. Only Caddy listens to CloudFront.

## Deploy from GitHub

**Built, never run:** it needs an AWS account. Until the variable below is set, the job skips itself.

On every push to `main`, once all other jobs of CI have passed, the job `deploy` builds our image, looks through it for known holes, pushes it, uploads the web apps, and updates the instance **if it is running**. It never starts it, because that costs money: a stopped one takes the release at its next `aws:up`. **A push to `main` during a demo restarts the services under it.**

To switch it on, after `terraform apply`:

```sh
gh variable set AWS_DEPLOY_ROLE --body "$(terraform output -raw deploy_role)"
gh variable set AWS_REGION --body eu-west-1   # only if it is another region
```

To switch it off: `gh variable delete AWS_DEPLOY_ROLE`.

- **No AWS key is kept in GitHub.** Each run signs in with a token of its own (OIDC), and the role takes it only from this repository's `main`. GitHub names the repository with its ids (`owner@id/name@id`), so one made later under the same name does not get in. A fork sets `github_repository`.
- **What the role may do** is in `deploy.tf`. It cannot read the secrets, start or stop the instance, or touch the anchors. But what it sends to the instance runs there as root, so **who may push to `main` has the demo**, secrets included.
- **An account can have GitHub's sign-in only once.** If yours has it already, import it: `terraform import aws_iam_openid_connect_provider.github <its arn>`.

`npm run scan:image` does the same scan on your machine. It fails on a high or critical hole that a newer version closes; exceptions are in `.grype.yaml`, each with its reason. **Holes that nobody has closed yet do not stop it.** On 2026-12-27 there were critical ones of that kind in Debian's `perl-base` and `glibc`, which come with the base image.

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
