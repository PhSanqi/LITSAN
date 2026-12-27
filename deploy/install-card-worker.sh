#!/usr/bin/env bash
# Install the LITSAN background card worker as a user timer. Enabling it is a separate, explicit step.
set -euo pipefail
MEMHUB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
USER_BIN="${LITSAN_USER_BIN:-$HOME/.local/bin}"
UNIT_DIR="$HOME/.config/systemd/user"
[[ -x "$USER_BIN/litsan" ]] || { echo "litsan CLI not found at $USER_BIN/litsan (set LITSAN_USER_BIN)." >&2; exit 2; }
mkdir -p "$UNIT_DIR"
escape_sed() { printf '%s' "$1" | sed 's/[&|]/\\&/g'; }
sed -e "s|@USER_BIN@|$(escape_sed "$USER_BIN")|g" "$MEMHUB_DIR/deploy/litsan-card-worker.service.in" > "$UNIT_DIR/litsan-card-worker.service"
cp "$MEMHUB_DIR/deploy/litsan-card-worker.timer" "$UNIT_DIR/litsan-card-worker.timer"
systemctl --user daemon-reload
echo "installed: $UNIT_DIR/litsan-card-worker.service"
echo "installed: $UNIT_DIR/litsan-card-worker.timer"
echo "next: systemctl --user enable --now litsan-card-worker.timer"
