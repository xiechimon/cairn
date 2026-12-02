#!/usr/bin/env bash
set -euo pipefail
umask 077

BUILD_CHECKOUT="${CAIRN_DEPLOY_BUILD_CHECKOUT:-${CAIRN_CHECKOUT:-$HOME/deploy-build}}"
APP_ROOT="${CAIRN_DEPLOY_APP_ROOT:-$HOME/cairn-server}"
STATE="${CAIRN_DEPLOY_STATE:-$HOME/.local/state/cairn-deploy}"
DB="${CAIRN_DATA_DIR:-$HOME/.cairn/server}/server.db"
REPO="${CAIRN_REPO:-xiechimon/cairn}"
REQUIRED_CHECKS="${CAIRN_REQUIRED_CHECKS:-check pack-smoke e2e-gate}"
SCAN_COMMITS="${CAIRN_DEPLOY_SCAN_COMMITS:-50}"
MIN_INTERVAL_SECONDS="${CAIRN_DEPLOY_MIN_INTERVAL_SECONDS:-7200}"
QUIET_SECONDS="${CAIRN_DEPLOY_QUIET_SECONDS:-300}"
LAG_LIMIT_SECONDS="${CAIRN_DEPLOY_LAG_LIMIT_SECONDS:-7200}"
MACHINE_NAME="${CAIRN_DEPLOY_MACHINE_NAME:-$(hostname -s)}"
LAG_ISSUES="${CAIRN_DEPLOY_LAG_ISSUES:-0}"
GH_WRAPPER="${CAIRN_GH_WRAPPER:-}"
DEPLOY_NOW=0

mkdir -p "$STATE"
if [ "${CAIRN_DEPLOY_WATCH_COPY:-}" != 1 ]; then
  ops_dir="$(cd "$(dirname "$0")" && pwd)"
  running_dir="$(mktemp -d "$STATE/deploy-watch.running.XXXXXX")"
  cp "$0" "$running_dir/deploy-watch.sh"
  cp "$ops_dir/deploy-self.sh" "$ops_dir/github-ci-evidence.mjs" "$ops_dir/secret-redaction.mjs" "$ops_dir/stage-server-artifact.mjs" "$ops_dir/fetch-server-artifact.mjs" "$running_dir/"
  CAIRN_DEPLOY_WATCH_COPY=1 CAIRN_DEPLOY_WATCH_COPY_DIR="$running_dir" exec bash "$running_dir/deploy-watch.sh" "$@"
fi
OPS_DIR="$(cd "$(dirname "$0")" && pwd)"
RUNNING_DIR="$(dirname "$0")"
trap 'if [ "${CAIRN_DEPLOY_WATCH_COPY_DIR:-}" = "$RUNNING_DIR" ]; then rm -rf "$RUNNING_DIR"; fi' EXIT

for arg in "$@"; do
  case "$arg" in
    --now) DEPLOY_NOW=1 ;;
    *) echo "usage: deploy-watch.sh [--now]" >&2; exit 2 ;;
  esac
done
[ ! -e "$STATE/deploy-now" ] || DEPLOY_NOW=1

log() { echo "$(date -u +%FT%TZ) $*"; }

sqlite_ro() {
  local path="$1" sql="$2"
  if [ ! -e "${path}-shm" ] && [ ! -e "${path}-wal" ]; then
    sqlite3 "file:${path}?immutable=1" "$sql"
  else
    sqlite3 -readonly "$path" "$sql"
  fi
}

has_table() {
  [ "$(sqlite_ro "$DB" "select count(*) from sqlite_master where type='table' and name='$1'" 2>/dev/null || echo 0)" = 1 ]
}

precheck_cadence_and_quiet() {
  if [ "$MIN_INTERVAL_SECONDS" -gt 0 ] 2>/dev/null && [ -s "$STATE/deployed.json" ]; then
    local elapsed_since_deploy
    elapsed_since_deploy="$(node -e '
      const fs = require("node:fs");
      try {
        const row = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        if (row.result === "deployed" && typeof row.at === "string") {
          const ts = Date.parse(row.at);
          if (Number.isFinite(ts)) process.stdout.write(String(Math.floor((Date.now() - ts) / 1000)));
        }
      } catch {}
    ' "$STATE/deployed.json" 2>/dev/null || true)"
    if [ -n "$elapsed_since_deploy" ] && [ "$elapsed_since_deploy" -ge 0 ] && [ "$elapsed_since_deploy" -lt "$MIN_INTERVAL_SECONDS" ]; then
      log "skipping auto deploy during min-interval (${elapsed_since_deploy}s < ${MIN_INTERVAL_SECONDS}s)"
      return 1
    fi
  fi
  [ -s "$DB" ] || return 0
  local active_count=0 scope="status='claimed' and machineId is null"
  [ -z "${CAIRN_DEPLOY_RUNNER_CHECKOUT:-}" ] || scope="status='claimed'"
  if has_table step; then
    active_count=$((active_count + $(sqlite_ro "$DB" "select count(*) from step where $scope" 2>/dev/null || echo 0)))
  fi
  if has_table computer_call; then
    active_count=$((active_count + $(sqlite_ro "$DB" "select count(*) from computer_call where state in ('dispatched','running') and tool <> 'request_takeover'" 2>/dev/null || echo 0)))
  fi
  if has_table chief_thread; then
    active_count=$((active_count + $(sqlite_ro "$DB" "select count(*) from chief_thread where activeRun is not null and archivedAt is null" 2>/dev/null || echo 0)))
    if has_table coordinator_input; then
      active_count=$((active_count + $(sqlite_ro "$DB" "select count(*) from coordinator_input i join chief_thread t on t.id=i.threadId where i.state='pending' and t.archivedAt is null" 2>/dev/null || echo 0)))
    fi
  fi
  if [ "$active_count" -gt 0 ]; then
    log "skipping auto deploy while active work is running (active=$active_count)"
    return 1
  fi
  if [ "$QUIET_SECONDS" -gt 0 ] 2>/dev/null && has_table chief_thread; then
    local last_turn=0 last_msg=0 last_activity=0 quiet_elapsed=""
    last_turn="$(sqlite_ro "$DB" "select coalesce(max(lastTurnAt), 0) from chief_thread where archivedAt is null" 2>/dev/null || echo 0)"
    if has_table chief_message; then
      last_msg="$(sqlite_ro "$DB" "select coalesce(max(m.createdAt), 0) from chief_message m join chief_thread t on t.id=m.threadId where t.archivedAt is null" 2>/dev/null || echo 0)"
    fi
    last_activity="$last_turn"
    [ "${last_msg:-0}" -gt "${last_activity:-0}" ] 2>/dev/null && last_activity="$last_msg"
    if [ "${last_activity:-0}" -gt 0 ] 2>/dev/null; then
      quiet_elapsed="$(node -e '
        const ts = Number(process.argv[1]);
        if (Number.isFinite(ts) && ts > 0) process.stdout.write(String(Math.floor((Date.now() - ts) / 1000)));
      ' "$last_activity" 2>/dev/null || true)"
      if [ -n "$quiet_elapsed" ] && [ "$quiet_elapsed" -ge 0 ] && [ "$quiet_elapsed" -lt "$QUIET_SECONDS" ]; then
        log "skipping auto deploy during quiet buffer (${quiet_elapsed}s < ${QUIET_SECONDS}s)"
        return 1
      fi
    fi
  fi
  return 0
}

lag_reason() {
  if [ -e "$STATE/hold" ]; then
    echo "a deploy hold is set: $(head -n1 "$STATE/hold")"
  elif [ -s "$STATE/last-attempt" ] && [ -s "$STATE/last-reason" ]; then
    echo "last attempt: $(cat "$STATE/last-attempt"); $(cat "$STATE/last-reason")"
  elif [ -s "$STATE/last-attempt" ]; then
    echo "last attempt: $(cat "$STATE/last-attempt")"
  else
    echo "no green main commit newer than the deployed one, or no attempt yet"
  fi
}

gh_command() {
  if [ -n "$GH_WRAPPER" ]; then "$GH_WRAPPER" gh "$@"; else command gh "$@"; fi
}

check_lag() {
  [ "$LAG_ISSUES" = 1 ] || return 0
  command -v gh >/dev/null 2>&1 || [ -n "$GH_WRAPPER" ] || return 0
  local head oldest committed age open_issue title body
  head="$(git -C "$BUILD_CHECKOUT" rev-parse origin/main)"
  title="deploy lag: $MACHINE_NAME is behind main"
  open_issue="$(gh_command issue list -R "$REPO" --state open --author "@me" --search "\"$title\" in:title" --json number --jq '.[0].number // empty' 2>/dev/null)" || return 0
  if [ "$deployed" = "$head" ]; then
    if [ -n "$open_issue" ]; then
      gh_command issue close "$open_issue" -R "$REPO" -c "Caught up: $MACHINE_NAME runs $head." >/dev/null 2>&1 || true
    fi
    return 0
  fi
  oldest="$(git -C "$BUILD_CHECKOUT" rev-list --reverse --first-parent "$deployed..origin/main" 2>/dev/null | head -n1)"
  [ -n "$oldest" ] || return 0
  committed="$(git -C "$BUILD_CHECKOUT" show -s --format=%ct "$oldest")"
  age=$(($(date +%s) - committed))
  [ "$age" -gt "$LAG_LIMIT_SECONDS" ] || return 0
  mkdir -p "$STATE/alarms"
  [ ! -e "$STATE/alarms/$head" ] || return 0
  body="$(printf '%s runs `%s`; origin/main is `%s`. The oldest undeployed main commit `%s` landed %s minutes ago (limit %s).\n\nReason: %s\n\nOpened by deploy-watch; closed automatically once the deployed SHA equals main.' \
    "$MACHINE_NAME" "$deployed" "$head" "$oldest" "$((age / 60))" "$((LAG_LIMIT_SECONDS / 60)) minutes" "$(lag_reason)")"
  if [ -n "$open_issue" ]; then
    gh_command issue comment "$open_issue" -R "$REPO" -b "$body" >/dev/null 2>&1 || return 0
  else
    gh_command issue create -R "$REPO" -t "$title" -b "$body" >/dev/null 2>&1 || return 0
  fi
  touch "$STATE/alarms/$head"
}

if [ -e "$STATE/in-progress" ]; then
  log "recovering an interrupted deploy"
  CAIRN_DEPLOY_RUNNING_COPY= bash "$OPS_DIR/deploy-self.sh" --recover
  exit $?
fi

git -C "$BUILD_CHECKOUT" fetch -q --tags --force origin main
if [ ! -e "$STATE/lock" ]; then
  git -C "$BUILD_CHECKOUT" checkout -q --detach origin/main >/dev/null 2>&1 || true
fi
raw=""
[ -f "$APP_ROOT/DEPLOYED_SHA" ] && raw="$(head -n1 "$APP_ROOT/DEPLOYED_SHA" | tr -d '[:space:]')"
[ -n "$raw" ] || { echo "cannot read $APP_ROOT/DEPLOYED_SHA" >&2; exit 1; }
deployed="$(git -C "$BUILD_CHECKOUT" rev-parse --verify "$raw^{commit}" 2>/dev/null)" || {
  echo "cannot resolve deployed SHA $raw" >&2
  exit 1
}
check_lag || true
if [ "$deployed" = "$(git -C "$BUILD_CHECKOUT" rev-parse origin/main)" ]; then
  rm -f "$STATE/deploy-now"
  exit 0
fi
if [ -e "$STATE/hold" ]; then
  log "holding: $(head -n1 "$STATE/hold")"
  exit 0
fi
if [ "$DEPLOY_NOW" = 0 ] && ! precheck_cadence_and_quiet; then
  exit 0
fi

marker_required=0
probe_sql="select count(*) from sqlite_master where type = 'trigger' and name = 'step_require_writer_generation_update'"
if [ -e "$DB-shm" ] || [ -e "$DB-wal" ]; then
  live_marker="$(sqlite3 -readonly "$DB" "$probe_sql" 2>&1)" || live_marker=error
else
  live_marker="$(sqlite3 "file:$DB?immutable=1" "$probe_sql" 2>&1)" || live_marker=error
fi
if [ "$live_marker" = error ] || { [ "$live_marker" != 0 ] && [ "$live_marker" != 1 ]; }; then
  log "step marker probe failed: $live_marker; not deploying"
  exit 0
fi
if [ "$live_marker" = 1 ] && ! bash "$OPS_DIR/deploy-self.sh" --marker-aware "$APP_ROOT"; then
  marker_required=1
  log "live step storage is marked but the active release cannot write it; deploying only marker-aware builds"
fi

range="$deployed..origin/main"
if ! git -C "$BUILD_CHECKOUT" merge-base --is-ancestor "$deployed" origin/main; then
  range="origin/main"
fi
required_csv="${REQUIRED_CHECKS// /,}"
target=""
head_sha="$(git -C "$BUILD_CHECKOUT" rev-parse origin/main)"
not_green=0
api_error=""
while read -r sha; do
  [ ! -e "$STATE/failed/$sha" ] || continue
  [ "$marker_required" = 0 ] || git -C "$BUILD_CHECKOUT" grep -qiF step_require_writer_generation_update "$sha" -- 'apps/server/drizzle/*.sql' || continue
  superseded=()
  [ "$sha" = "$head_sha" ] || superseded=(--superseded)
  status=0
  evidence_out="$(node "$OPS_DIR/github-ci-evidence.mjs" --repo "$REPO" --sha "$sha" --required "$required_csv" --state "$STATE" ${superseded[@]+"${superseded[@]}"} 2>&1)" || status=$?
  if [ "$status" = 0 ]; then
    target="$sha"
    break
  fi
  if [ "$status" = 1 ]; then
    not_green=$((not_green + 1))
    continue
  fi
  api_error="$evidence_out"
  break
done < <(git -C "$BUILD_CHECKOUT" rev-list --first-parent --max-count "$SCAN_COMMITS" "$range")

if [ -z "$target" ]; then
  if [ -n "$api_error" ]; then
    log "no deploy target: CI evidence unavailable, stopped scanning: $api_error"
  else
    log "no deploy target: $not_green commit(s) between $deployed and origin/main are not green"
  fi
  exit 0
fi
rm -f "$STATE/deploy-now"
log "deploying $target (currently $deployed)"
set +e
CAIRN_DEPLOY_RUNNING_COPY= bash "$OPS_DIR/deploy-self.sh" "$target"
status=$?
set -e
printf 'target=%s\nstatus=%s\nat=%s\n' "$target" "$status" "$(date -u +%FT%TZ)" >"$STATE/last-attempt"
exit "$status"
