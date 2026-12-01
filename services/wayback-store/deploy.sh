#!/usr/bin/env bash
# Deploy services/wayback-store to the storage LXC.
#
#   services/wayback-store/deploy.sh <ssh-target>     e.g. root@192.168.1.x
#
# Needs: the LXC already exists, with its data disk mounted at /srv/wayback-store
# (guest storage belongs on vg_sdc, never the system SSD; see ~/AGENTS-proxmox.md).
# The bearer token is WORKER_API_KEY from the tokens CLI; it is written into a
# 0600 env file on the guest and never echoed.
set -euo pipefail

TARGET="${1:?usage: deploy.sh <ssh-target>}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOKEN="$(tokens show WORKER_API_KEY --value-only)"
[ -n "$TOKEN" ] || { echo "WORKER_API_KEY not found in tokens CLI" >&2; exit 1; }

echo "==> syncing code to $TARGET:/opt/wayback-store"
rsync -a --delete --exclude .venv --exclude __pycache__ --exclude '*.egg-info' \
  "$HERE/" "$TARGET:/opt/wayback-store/"

echo "==> installing (python venv + docling) and writing env file"
ssh "$TARGET" bash -s <<REMOTE
set -euo pipefail
id wayback >/dev/null 2>&1 || useradd --system --home /srv/wayback-store --shell /usr/sbin/nologin wayback
mkdir -p /srv/wayback-store /etc/wayback-store
chown wayback:wayback /srv/wayback-store
mountpoint -q /srv/wayback-store || { echo "REFUSING: /srv/wayback-store is not a mount point; result bytes would land on the root disk. Mount the guest data disk (vg_sdc) there first." >&2; exit 1; }
cd /opt/wayback-store
python3 -m venv .venv
.venv/bin/pip install -q --upgrade pip
.venv/bin/pip install -q -e '.[docling]'
umask 077
cat > /etc/wayback-store/env <<ENV
STORE_ROOT=/srv/wayback-store
STORE_TOKEN=$TOKEN
STORE_PORT=8790
ENV
install -m 0644 wayback-store.service /etc/systemd/system/wayback-store.service
systemctl daemon-reload
systemctl enable --now wayback-store
systemctl restart wayback-store
REMOTE

echo "==> probing /health (public, component states only)"
for i in 1 2 3 4 5 6 7 8 9 10; do
  if ssh "$TARGET" curl -fsS http://127.0.0.1:8790/health; then echo; exit 0; fi
  sleep 3
done
echo "wayback-store did not become healthy; see: ssh $TARGET journalctl -u wayback-store -n 100" >&2
exit 1
