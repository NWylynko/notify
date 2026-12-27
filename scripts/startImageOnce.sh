#!/bin/bash
# Starts a built image against an empty Postgres, and passes once the server
# answers and says it was built from the right commit. Every value is made up.
#
#   scripts/startImageOnce.sh IMAGE COMMIT
set -euo pipefail
image=$1
commit=$2
name=notify-image-start-$$

cleanup() {
  docker rm -f "$name-server" "$name-postgres" >/dev/null 2>&1 || true
  docker network rm "$name" >/dev/null
}
docker network create "$name" >/dev/null
trap cleanup EXIT

docker run -d --name "$name-postgres" --network "$name" -e POSTGRES_PASSWORD=made-up postgres:18-alpine >/dev/null
# Over TCP, because the server that only prepares the database doesn't listen there.
timeout 60 docker exec "$name-postgres" sh -c 'until pg_isready -q -h 127.0.0.1; do sleep 0.2; done'

read -r public private < <(docker run --rm "$image" node -e \
  'import("web-push").then((w) => { const k = w.generateVAPIDKeys(); console.log(k.publicKey, k.privateKey); })')
docker run -d --name "$name-server" --network "$name" \
  -e DATABASE_URL="postgres://postgres:made-up@$name-postgres:5432/postgres" \
  -e VAPID_PUBLIC_KEY="$public" -e VAPID_PRIVATE_KEY="$private" \
  -e CF_ACCESS_TEAM_DOMAIN=https://example.cloudflareaccess.com -e CF_ACCESS_AUD=made-up \
  "$image" >/dev/null
# Not a pipe: `docker logs -f` would go on waiting after grep has seen the line.
if ! timeout 60 grep -m 1 "notify listening" < <(docker logs -f "$name-server" 2>&1); then
  docker logs "$name-server"
  echo "The image didn't start."
  exit 1
fi

health=$(docker exec "$name-server" node -e 'fetch("http://127.0.0.1:3000/healthz").then((r) => r.text()).then(console.log)')
if [ "$health" != "{\"status\":\"ok\",\"version\":\"${commit::7}\"}" ]; then
  echo "/healthz says $health, but the commit is ${commit::7}."
  exit 1
fi
echo "$image starts, and is ${commit::7}."
