#!/usr/bin/env bash
# Copy notify's production values from Infisical into the cluster's notify-secrets
# Secret, then restart the app so pods pick them up. Run after changing a value.
set -euo pipefail
cd "$(dirname "$0")/.."
infisical export --env=prod --format=dotenv \
  | kubectl create secret generic notify-secrets -n notify --from-env-file=/dev/stdin --dry-run=client -o yaml \
  | kubectl apply -f -
kubectl -n notify rollout restart deployment/notify
