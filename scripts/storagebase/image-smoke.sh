#!/usr/bin/env bash
# Starts a built StorageBase image, waits for its health endpoint, and loads the fork's staged SDKs inside it.
# Usage: scripts/storagebase/image-smoke.sh <image>
set -euo pipefail

image="${1:?usage: image-smoke.sh <image>}"
container="$(docker run -d -p 127.0.0.1::3000 \
  -e JWT_SECRET=smoke-test-secret-only-32-chars-ok \
  -e ADMIN_EMAIL=admin@example.org -e ADMIN_PASSWORD=smoke-admin \
  -e USER_EMAIL=user@example.org -e USER_PASSWORD=smoke-user \
  "$image")"
trap 'docker rm -f "$container" >/dev/null' EXIT

# Empty when the container has already exited; the loop then fails and prints its log.
address="$(docker port "$container" 3000/tcp 2>/dev/null | head -1 || true)"
healthy=false
for _ in $(seq 1 60); do
  if curl -fsS --max-time 2 "http://$address/api/db/health" >/dev/null 2>&1; then
    healthy=true
    break
  fi
  sleep 1
done
if [ "$healthy" != true ]; then
  echo "::error::the image did not answer /api/db/health within 60 seconds"
  docker logs "$container"
  exit 1
fi

docker exec -w /app "$container" node -e '
  const sdks = ["@azure/identity", "@azure/storage-blob", "@azure/keyvault-secrets", "@azure/keyvault-keys",
    "@azure/keyvault-certificates", "@platformatic/kafka"];
  Promise.all(sdks.map((sdk) => import(sdk))).then(() => console.log("fork SDKs load:", sdks.join(", ")));
'
echo "image starts and answers /api/db/health"
