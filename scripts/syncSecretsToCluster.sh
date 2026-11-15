#!/usr/bin/env bash
# Copy notify's production values from Infisical into the cluster's notify-secrets
# Secret, then restart the app so pods pick them up. Run after changing a value.
#
# JSON, not dotenv: `infisical export --format=dotenv` single-quotes values and
# `kubectl --from-env-file` keeps the quotes, which corrupts every URL.
set -euo pipefail
cd "$(dirname "$0")/.."
infisical export --env=prod --projectId=cb207835-bafe-4ef1-a993-8bcfb89ddc7f --format=json \
  | node -e '
      let input = "";
      process.stdin.on("data", (d) => (input += d)).on("end", () => {
        const parsed = JSON.parse(input);
        const stringData = Array.isArray(parsed)
          ? Object.fromEntries(parsed.map(({ key, value }) => [key, value]))
          : parsed;
        if (!Object.keys(stringData).length) throw new Error("Infisical export returned no values");
        console.log(JSON.stringify({
          apiVersion: "v1",
          kind: "Secret",
          metadata: { name: "notify-secrets", namespace: "notify" },
          type: "Opaque",
          stringData,
        }));
      });
    ' \
  | kubectl apply -f -
kubectl -n notify rollout restart deployment/notify
kubectl -n notify rollout status deployment/notify --timeout=180s
