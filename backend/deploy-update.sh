#!/usr/bin/env bash
set -Eeuo pipefail

SERVICE="aivel-vpn-api.service"
BOT_SERVICE="aivel-vpn-bot-standalone.service"
BOT_CONTAINER="aivel-vpn-bot-standalone"
CONTAINER="aivel-vpn-api"
IMAGE="localhost/aivel-vpn-api:update-$(date +%Y%m%d-%H%M%S)"
ENV_FILE="/opt/aivel-closed-test/bridge.env"
DATA_DIR="/opt/aivel-closed-test/data"
DB_FILE="${DATA_DIR}/orders.sqlite"
PORT="18080"
UNIT_FILE="/etc/systemd/system/${SERVICE}"

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

for command in podman curl cp mkdir date grep sed head mv seq sleep systemctl journalctl find; do
  command -v "$command" >/dev/null || fail "Missing command: $command"
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[[ -f "${SCRIPT_DIR}/Containerfile" && -f "${SCRIPT_DIR}/server.mjs" ]] || fail "Run this script from the backend source directory."
[[ -f "$ENV_FILE" ]] || fail "Missing server env file: $ENV_FILE"
[[ -d "$DATA_DIR" && -f "$DB_FILE" ]] || fail "Existing database not found at $DB_FILE; refusing update."
[[ -f "$UNIT_FILE" ]] || fail "Systemd unit not found: $UNIT_FILE"
systemctl is-active --quiet "$SERVICE" || fail "$SERVICE is not active; inspect the service before updating."
bot_was_active=0
if systemctl is-active --quiet "$BOT_SERVICE"; then bot_was_active=1; fi
podman container exists "$CONTAINER" || fail "Running API container $CONTAINER was not found."
podman inspect --format '{{.State.Running}}' "$CONTAINER" | grep -qx true || fail "API container is not running."

for key in AIVEL_DB AIVEL_BOT_TOKEN AIVEL_MINIAPP_ORIGIN AIVEL_MARZBAN_API AIVEL_MARZBAN_USER AIVEL_MARZBAN_PASSWORD AIVEL_MARZBAN_INBOUND AIVEL_SUBSCRIPTION_ORIGIN AIVEL_PLATEGA_MERCHANT_ID AIVEL_PLATEGA_SECRET AIVEL_ADMIN_TELEGRAM_IDS AIVEL_PAYOUT_ENCRYPTION_KEY; do
  grep -q "^$key=" "$ENV_FILE" || fail "Missing required environment variable: $key"
done
grep -Eq '^AIVEL_ADMIN_TELEGRAM_IDS=[1-9][0-9]{0,15}(,[1-9][0-9]{0,15})*$' "$ENV_FILE" || fail "AIVEL_ADMIN_TELEGRAM_IDS must contain one or more Telegram IDs."
grep -Eq '^AIVEL_PAYOUT_ENCRYPTION_KEY=[a-fA-F0-9]{64}$' "$ENV_FILE" || fail "AIVEL_PAYOUT_ENCRYPTION_KEY must be a 32-byte hex key."
grep -q '^AIVEL_DB=/data/orders.sqlite$' "$ENV_FILE" || fail "AIVEL_DB must remain /data/orders.sqlite."
mounts="$(podman inspect --format '{{range .Mounts}}{{.Source}}:{{.Destination}} {{end}}' "$CONTAINER")"
[[ "$mounts" == *"${DATA_DIR}:/data"* ]] || fail "The API container does not use the expected database mount."
origin="$(sed -n 's/^AIVEL_MINIAPP_ORIGIN=//p' "$ENV_FILE" | head -n 1)"
[[ "$origin" == https://* ]] || fail "Mini App origin must use HTTPS."

timestamp="$(date +%Y%m%d-%H%M%S)"
backup_dir="/opt/aivel-closed-test/backups/update-${timestamp}"
rollback_container="${CONTAINER}-rollback-${timestamp}"
old_renamed=0
new_created=0

RELEASE_SHA="${AIVEL_RELEASE_SHA:-}"
if [[ ! "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  RELEASE_SHA="$(curl -fsSL --max-time 10 https://api.github.com/repos/islamnarziev45-rgb/aivel-miniapp/commits/main | sed -n 's/.*"sha": "\([0-9a-f]\{40\}\)".*/\1/p' | head -n 1)"
fi
[[ "$RELEASE_SHA" =~ ^[0-9a-f]{40}$ ]] || fail "Could not resolve an immutable Git commit for this deployment."
printf 'Deploying AIVEL source commit %s\n' "$RELEASE_SHA"
RAW_BASE="https://raw.githubusercontent.com/islamnarziev45-rgb/aivel-miniapp/${RELEASE_SHA}/backend"
for file in Containerfile server.mjs source/subscriptions.mjs source/marzban.mjs source/platega.mjs source/payment-callback.mjs; do
  curl -fsSL "${RAW_BASE}/${file}" -o "${SCRIPT_DIR}/${file}.new"
  mv "${SCRIPT_DIR}/${file}.new" "${SCRIPT_DIR}/${file}"
done

podman build --pull=never -t "$IMAGE" -f "${SCRIPT_DIR}/Containerfile" "$SCRIPT_DIR"

rollback() {
  status=$?
  if (( status != 0 )); then
    printf 'Update failed; restoring the previous API container. Database backup: %s\n' "$backup_dir" >&2
    systemctl stop "$SERVICE" >/dev/null 2>&1 || true
    if (( new_created )); then podman rm -f "$CONTAINER" >/dev/null 2>&1 || true; fi
    if (( old_renamed )); then
      podman rename "$rollback_container" "$CONTAINER" >/dev/null 2>&1 || true
    fi
    systemctl reset-failed "$SERVICE" >/dev/null 2>&1 || true
    systemctl start "$SERVICE" >/dev/null 2>&1 || true
    if (( bot_was_active )); then
      systemctl reset-failed "$BOT_SERVICE" >/dev/null 2>&1 || true
      systemctl start "$BOT_SERVICE" >/dev/null 2>&1 || true
    fi
  fi
  exit "$status"
}
trap rollback EXIT

systemctl stop "$SERVICE"
mkdir -p "$backup_dir"
cp -a "$DB_FILE" "$backup_dir/"
for sidecar in "${DB_FILE}-wal" "${DB_FILE}-shm"; do
  [[ ! -e "$sidecar" ]] || cp -a "$sidecar" "$backup_dir/"
done

podman rename "$CONTAINER" "$rollback_container"
old_renamed=1
podman create --pull=never --name "$CONTAINER" --network=host \
  --env-file "$ENV_FILE" --env "AIVEL_API_PORT=${PORT}" \
  -v "${DATA_DIR}:/data" "$IMAGE" >/dev/null
new_created=1

systemctl reset-failed "$SERVICE" >/dev/null 2>&1 || true
systemctl start "$SERVICE"
healthy=0
for attempt in $(seq 1 20); do
  if [[ "$(curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/health" || true)" == "200" ]]; then
    healthy=1
    break
  fi
  sleep 1
done
(( healthy == 1 )) || { podman logs --tail 60 "$CONTAINER" >&2; fail "Updated API health check failed."; }

ready_status="$(curl -sS --max-time 12 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/ready" || true)"
[[ "$ready_status" == "200" ]] || {
  podman logs --tail 60 "$CONTAINER" >&2
  fail "Updated API is alive, but Marzban readiness failed (HTTP ${ready_status}); previous container will be restored."
}

headers="$(curl -sS -D - -o /dev/null -X OPTIONS "http://127.0.0.1:${PORT}/miniapp/subscription" \
  -H "Origin: ${origin}" -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type,x-telegram-init-data')"
grep -Fqi "Access-Control-Allow-Origin: ${origin}" <<<"$headers" || fail "Mini App CORS check failed."
systemctl is-active --quiet "$SERVICE" || fail "Updated API service is not active."

if (( bot_was_active )); then
  systemctl start "$BOT_SERVICE"
  bot_healthy=0
  for attempt in $(seq 1 15); do
    if systemctl is-active --quiet "$BOT_SERVICE" &&
       podman inspect --format '{{.State.Running}}' "$BOT_CONTAINER" 2>/dev/null | grep -qx true; then
      bot_healthy=1
      break
    fi
    sleep 1
  done
  (( bot_healthy == 1 )) || {
    journalctl -u "$BOT_SERVICE" -n 40 --no-pager >&2 || true
    fail "API is healthy, but the previously active bot did not restart."
  }
fi

trap - EXIT
find /opt/aivel-closed-test/backups -mindepth 1 -maxdepth 1 -type d -name 'update-*' -mtime +14 -exec rm -rf -- {} +
printf 'Updated API is healthy. Source commit: %s. Previous container retained as %s. Database backup: %s\n' "$RELEASE_SHA" "$rollback_container" "$backup_dir"

