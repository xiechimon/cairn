#!/usr/bin/env bash
set -euo pipefail
umask 077

usage() {
  cat >&2 <<'USAGE'
usage: install-eval-daily.sh --env-file <path> --systemd [--hour <0-23>] [--minute <0-59>] [--timezone <IANA zone>] [--no-start]
USAGE
  exit 2
}

ENV_FILE=""
MODE=""
HOUR="3"
MINUTE="0"
TIMEZONE="Asia/Shanghai"
NO_START=0

while [ $# -gt 0 ]; do
  case "$1" in
    --env-file) ENV_FILE="${2:-}"; shift 2 ;;
    --systemd) MODE="systemd"; shift ;;
    --hour) HOUR="${2:-}"; shift 2 ;;
    --minute) MINUTE="${2:-}"; shift 2 ;;
    --timezone) TIMEZONE="${2:-}"; shift 2 ;;
    --no-start) NO_START=1; shift ;;
    *) usage ;;
  esac
done

[ -n "$ENV_FILE" ] && [ "$MODE" = "systemd" ] || usage
[[ "$HOUR" =~ ^[0-9]+$ ]] && [ "$HOUR" -ge 0 ] && [ "$HOUR" -le 23 ] || usage
[[ "$MINUTE" =~ ^[0-9]+$ ]] && [ "$MINUTE" -ge 0 ] && [ "$MINUTE" -le 59 ] || usage
[[ "$TIMEZONE" =~ ^[A-Za-z0-9_+/-]+$ ]] || usage
[ -f "$ENV_FILE" ] || { echo "missing env file $ENV_FILE" >&2; exit 2; }

set -a
. "$ENV_FILE"
set +a

REPO="${EVAL_DAILY_REPO:-}"
STATE="${EVAL_DAILY_STATE:-}"
[ -n "$REPO" ] || { echo "EVAL_DAILY_REPO is required in $ENV_FILE" >&2; exit 2; }
[ -n "$STATE" ] || { echo "EVAL_DAILY_STATE is required in $ENV_FILE" >&2; exit 2; }
[ -f "$REPO/scripts/ops/eval-daily.mjs" ] || {
  echo "$REPO does not contain scripts/ops/eval-daily.mjs" >&2
  exit 2
}
[ -f "$REPO/scripts/owned-process.mjs" ] || {
  echo "$REPO does not contain scripts/owned-process.mjs" >&2
  exit 2
}
command -v node >/dev/null 2>&1 || { echo "node not found on PATH after sourcing $ENV_FILE" >&2; exit 2; }
command -v pnpm >/dev/null 2>&1 || { echo "pnpm not found on PATH after sourcing $ENV_FILE" >&2; exit 2; }
for path in "$ENV_FILE" "$REPO" "$STATE"; do
  case "$path" in
    *[[:space:]\"%\$]*) echo "path contains whitespace, quote, % or \$: $path" >&2; exit 2 ;;
  esac
done

mkdir -p "$STATE"

NAME="${EVAL_DAILY_UNIT:-cairn-eval-daily}"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$UNIT_DIR"

cat >"$UNIT_DIR/$NAME.service" <<EOF2
[Unit]
Description=Cairn daily real-task eval

[Service]
Type=oneshot
Environment=CAIRN_HOME=$STATE/cairn-home
WorkingDirectory=$STATE
ExecStart=/bin/bash -c 'set -a; . "\$\$1"; set +a; exec node "\$\$EVAL_DAILY_REPO/scripts/owned-process.mjs" --name eval-daily --max-runtime-sec 8100 -- node "\$\$EVAL_DAILY_REPO/scripts/ops/eval-daily.mjs"' cairn-eval-daily $ENV_FILE
TimeoutStartSec=9000
Nice=10
IOSchedulingClass=idle
CPUWeight=20
MemoryHigh=6G
MemoryMax=8G
StandardOutput=append:$STATE/eval-daily.log
StandardError=append:$STATE/eval-daily.log
EOF2

cat >"$UNIT_DIR/$NAME.timer" <<EOF2
[Unit]
Description=Cairn daily real-task eval timer

[Timer]
OnCalendar=*-*-* $(printf '%02d:%02d:00' "$HOUR" "$MINUTE") $TIMEZONE
Persistent=true

[Install]
WantedBy=timers.target
EOF2

chmod 600 "$UNIT_DIR/$NAME.service" "$UNIT_DIR/$NAME.timer"
echo "wrote $UNIT_DIR/$NAME.service and $UNIT_DIR/$NAME.timer"
if [ "$NO_START" = 0 ]; then
  systemctl --user daemon-reload
  systemctl --user enable --now "$NAME.timer"
  echo "enabled $NAME.timer"
fi
