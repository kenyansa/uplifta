// The same images as infra/docker-compose.yml, so tests run against what the
// stack runs. A test in @uplifta/db checks the two stay in step.
export const POSTGRES_IMAGE = "postgres:16.16-alpine";
export const REDIS_IMAGE = "redis:8.6.10-alpine";
export const REDPANDA_IMAGE = "redpandadata/redpanda:v26.3.2";
export const VAULT_IMAGE = "hashicorp/vault:2.2.2";
export const MAILPIT_IMAGE = "axllent/mailpit:v1.35.1";
export const PROMETHEUS_IMAGE = "prom/prometheus:v3.17.0";
export const ALERTMANAGER_IMAGE = "prom/alertmanager:v0.29.0";
export const RABBITMQ_IMAGE = "rabbitmq:4.2.9-management-alpine";
