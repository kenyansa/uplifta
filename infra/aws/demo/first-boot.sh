#!/bin/bash
# Runs once, on the instance's first start. Terraform fills in max_minutes.
set -euo pipefail

# First of all, so that it holds even if the rest fails. The keeper stops the
# instance from outside; this stops it from inside, 10 minutes later, should
# the keeper not work.
cat > /etc/systemd/system/uplifta-off.service <<'UNIT'
[Unit]
Description=Turn the demo off: it has run for long enough
[Service]
Type=oneshot
ExecStart=/usr/bin/systemctl poweroff
UNIT
cat > /etc/systemd/system/uplifta-off.timer <<'UNIT'
[Unit]
Description=Limits how long the demo can run
[Timer]
OnBootSec=${max_minutes + 10}min
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now uplifta-off.timer

# The stack fits in 8 GB, but only just while everything starts.
fallocate -l 4G /swapfile
chmod 600 /swapfile
mkswap /swapfile
swapon /swapfile
echo "/swapfile none swap sw 0 0" >> /etc/fstab

dnf install -y docker
plugins=/usr/local/lib/docker/cli-plugins
mkdir -p "$plugins"
curl -fsSL --retry 5 -o "$plugins/docker-compose" \
  https://github.com/docker/compose/releases/download/v5.8.1/docker-compose-linux-x86_64
echo "cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359  $plugins/docker-compose" | sha256sum -c
chmod 755 "$plugins/docker-compose"
systemctl enable --now docker
