#!/bin/sh
# Boots the image the way infra/docker/docker-compose.yml does (simulated feeds, mock miner, no
# keys), on a read-only root filesystem like the ECS task, and checks that it becomes healthy,
# serves the API and the dashboard, and runs as a non-root user.
#   sh scripts/docker-smoke.sh [image] [host-port]
set -eu

IMAGE="${1:-arb:local}"
PORT="${2:-18787}"
NAME="arb-smoke-$$"

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- container logs ---"
    docker logs "$NAME" 2>&1 | tail -n 60 || true
  fi
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT INT TERM

docker run -d --name "$NAME" --read-only --tmpfs /tmp -p "127.0.0.1:${PORT}:8787" \
  -e APP_ENV=dev -e FEEDS=simulated -e SIM_SEED=42 -e LLM_PROVIDER=mock -e LOG_LEVEL=info \
  "$IMAGE" >/dev/null

i=0
until [ "$(docker inspect -f '{{.State.Health.Status}}' "$NAME")" = "healthy" ]; do
  i=$((i + 1))
  if [ "$(docker inspect -f '{{.State.Running}}' "$NAME")" != "true" ]; then
    echo "container exited before becoming healthy"
    exit 1
  fi
  if [ "$i" -gt 60 ]; then
    echo "container not healthy after 60 s"
    exit 1
  fi
  sleep 1
done

fetch() {
  docker exec "$NAME" node -e "
    fetch('http://127.0.0.1:8787$1').then(async (r) => {
      const body = await r.text();
      if (!r.ok) { console.error('$1 ->', r.status); process.exit(1); }
      process.stdout.write(body);
    }).catch((e) => { console.error(String(e)); process.exit(1); });"
}

health="$(fetch /api/health)"
echo "$health" | grep -q '"ok":true' || { echo "health is not ok: $health"; exit 1; }
echo "$health" | grep -q '"source":"simulated"' || { echo "feeds are not simulated: $health"; exit 1; }
fetch /api/prices | grep -q '"venue":"binance"' || { echo "no prices"; exit 1; }
fetch / | grep -qi '<div id="root"' || { echo "dashboard index not served"; exit 1; }

uid="$(docker exec "$NAME" id -u)"
[ "$uid" != "0" ] || { echo "container runs as root"; exit 1; }

echo "ok: $IMAGE is healthy, serves /api and the dashboard, uid $uid, read-only root"
