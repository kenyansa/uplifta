#!/bin/bash
# Runs on the instance, as root, each time `npm run aws:up` starts it. That
# command sends this file, with REGION and RELEASE set in front of it. It can
# run again at any time: what is there stays.
set -euo pipefail

home=/opt/uplifta
app=$home/app
mkdir -p "$home"
cd "$home"
umask 077

echo "waiting for the first boot to end"
cloud-init status --wait > /dev/null || { echo "the first boot failed: see /var/log/cloud-init-output.log" >&2; exit 1; }

# Names and values, one JSON object. Never printed: half of them are secrets.
parameters() {
  aws ssm get-parameters-by-path --region "$REGION" --path "/uplifta/demo/$1" --with-decryption \
    --query 'Parameters[].[Name,Value]' --output json
}
config() {
  aws ssm get-parameters-by-path --region "$REGION" --path /uplifta/demo/config \
    --query "Parameters[?Name=='/uplifta/demo/config/$1'].Value | [0]" --output text
}

images=$(config images)
instance=$(config instance-id)
export UPLIFTA_IMAGE="$images:app-$RELEASE"
export UPLIFTA_COMPOSE_OVERLAY=infra/aws/demo/stack/compose.yml

# What our containers say goes to CloudWatch, unless their Compose file says otherwise.
daemon=$(printf '{"log-driver":"awslogs","log-opts":{"awslogs-region":"%s","awslogs-group":"%s","tag":"{{.Name}}","mode":"non-blocking"}}' \
  "$REGION" "$(config log-group)")
if [[ "$(cat /etc/docker/daemon.json 2> /dev/null)" != "$daemon" ]]; then
  echo "$daemon" > /etc/docker/daemon.json
  systemctl restart docker
fi

aws ecr get-login-password --region "$REGION" \
  | docker login --username AWS --password-stdin "${images%%/*}" > /dev/null 2>&1

if [[ "$(cat release 2> /dev/null)" != "$RELEASE" ]]; then
  echo "taking release $RELEASE"
  docker pull --quiet "$UPLIFTA_IMAGE" > /dev/null
  rm -rf app.new
  box=$(docker create "$UPLIFTA_IMAGE")
  docker cp --quiet "$box:/app" app.new
  # The image's own Node, so that the host needs none.
  docker cp --quiet "$box:/usr/local/bin/node" node
  docker rm "$box" > /dev/null
  rm -rf app
  mv app.new app
  # The passwords made at the first start outlive every release.
  ln -s "$home/.env" app/.env
  # Containers do not run as root, and read their settings from here.
  chmod 755 "$home" app
  chmod -R a+rX app/infra
  echo "$RELEASE" > release
fi
export UPLIFTA_RABBITMQ_IMAGE="$images:$(cat app/infra/aws/demo/stack/rabbitmq.tag)"
[[ -e .env ]] || cp app/.env.example .env
chmod 600 .env

cd "$app"
{ parameters config; parameters secret; } | "$home/node" scripts/aws-settings.ts .env "$instance"

compose() {
  docker compose --env-file .env -f infra/docker-compose.yml -f "$UPLIFTA_COMPOSE_OVERLAY" "$@"
}

echo "starting Postgres, Kafka, RabbitMQ, Redis, Vault and Keycloak"
"$home/node" --conditions=@uplifta/source scripts/infra.ts up 2>&1 | tail -n 20
echo "starting our services"
compose --profile services up --detach --wait --wait-timeout 600 --quiet-pull 2>&1 | tail -n 20

if [[ ! -e "$home/seeded" ]]; then
  echo "seeding the demo"
  run() { "$home/node" --env-file=.env --conditions=@uplifta/source "services/$1-svc/seed/main.ts" | tail -n 5; }
  run registry
  run ledger
  run donation
  touch "$home/seeded"
fi

docker image prune --force > /dev/null
echo "ready"
