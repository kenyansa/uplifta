# syntax=docker/dockerfile:1.7
# One image with all of our services, for the AWS demo's instance. They run
# from their source, as they do on a developer's machine, so that the instance
# runs what is tested there. It also carries scripts/ and infra/, which set
# the stack up (start.sh).
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

WORKDIR /app
COPY . .
# No install scripts: nothing we run needs one.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

USER node
