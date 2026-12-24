> Part of the Uplifta spec. [CLAUDE.md](../../CLAUDE.md) holds the always-on rules and the index. Section numbers never change.

## 14. Deployment

### 14.1 Local

`docker compose -f infra/docker-compose.yml up`: Postgres, Redpanda, RabbitMQ, Redis, Vault (keys kept on disk, D25), Keycloak, Grafana/Loki/Tempo/Prometheus, all services, all apps, rail simulator. A tunnel (e.g. cloudflared) exposes callback URLs for real sandboxes. `npm run seed:demo` loads the demo story (§15).

### 14.2 AWS (Terraform, `infra/aws/`) — near-zero cost (D12)

Managed Kafka, managed RabbitMQ, RDS and NAT gateways bill by the hour whether or not anyone uses them; left running, they would cost hundreds of dollars a month. So AWS has two Terraform profiles.

**Profile `demo` (default, near zero):** the stack that is actually used.

| Need | How | Cost |
|---|---|---|
| Web apps (Connect, Admin, Field) | S3 + CloudFront | Free tier at demo traffic; can stay up permanently |
| Backend, Postgres, Redpanda, RabbitMQ, Redis, Vault, Keycloak | **One EC2 instance running the same Docker Compose stack**, public subnet, security group open to CloudFront only. HTTPS ends at CloudFront (VPC origin, D51, ADR-0015); Caddy passes requests to the gateway and Keycloak | Billed only while running; **started for a demo, stopped after** |
| Keys / secrets | SSM Parameter Store (standard tier) and one KMS key | Pennies a month |
| Audit anchor | S3 with Object Lock | Pennies a month |
| Logs | CloudWatch, short retention | Free tier at demo volume |
| CI/CD | GitHub Actions with OIDC to AWS | Free for public repos |

- `npm run aws:up` starts the instance and waits for health checks; `npm run aws:down` stops it. When stopped, the web apps show a friendly "demo is asleep — here is the recording" page.
- No NAT gateway, no load balancer, no Elastic IP left unattached (all billed hourly).
- An **AWS Budgets alert at $5** and $10, set up by Terraform. A scheduled Lambda stops the instance if it has run for more than 4 hours.
- If the AWS account still has free-tier credits, the instance cost may be covered by them; check in Phase 5.

**Profile `production-shape` (written, validated, rarely applied):** shows the design a real organisation would run. Proven with `terraform validate` and `terraform plan`; applied only briefly for a screenshot or recording, then destroyed.

| Need | AWS service |
|---|---|
| Services | ECS Fargate |
| Postgres | RDS PostgreSQL |
| Kafka | MSK Serverless |
| RabbitMQ | Amazon MQ for RabbitMQ |
| Redis | ElastiCache |
| Keys / secrets | KMS, Secrets Manager |
| Auth | Cognito |
| Traces | ADOT collector → X-Ray / CloudWatch |

The architecture write-up (§15) explains both profiles and why the demo uses the cheap one.
