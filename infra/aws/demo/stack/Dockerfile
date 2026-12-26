# syntax=docker/dockerfile:1.7
# One image with all of our services, for the AWS demo's instance. They run
# from their source, as they do on a developer's machine, so that the instance
# runs what is tested there. It also carries scripts/ and infra/, which set
# the stack up (start.sh).
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS install

WORKDIR /app
COPY . .
# No install scripts: nothing we run needs one.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

# Nothing here installs packages, and npm brings packages of its own, with
# their own holes.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx \
  /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg

WORKDIR /app
COPY --from=install /app .

USER node
