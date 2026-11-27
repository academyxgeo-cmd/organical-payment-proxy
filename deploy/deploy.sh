#!/usr/bin/env bash
# Pull the latest code and restart. Run on the server: sudo /opt/organical-bog-payment/deploy/deploy.sh
set -euo pipefail

APP_DIR=/opt/organical-bog-payment

cd "$APP_DIR"
sudo -u organical git pull --ff-only
sudo -u organical npm ci --omit=dev --no-audit --no-fund
systemctl restart organical-bog
sleep 2
systemctl --no-pager --lines=15 status organical-bog
