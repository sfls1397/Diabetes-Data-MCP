#!/bin/sh
set -eu
DIR=$(CDPATH='' cd -- "$(dirname "$0")" && pwd)
REPO=$(CDPATH='' cd -- "$DIR/.." && pwd)
NODE=${1:-$(command -v node || true)}
WHICH=${2:-all}
test -x "$NODE" || { echo "Node 22.5+ binary not found; pass its absolute path" >&2; exit 1; }
case "$WHICH" in
  tconnectsync) test -x "$HOME/.diabetes-data/tconnectsync/venv/bin/tconnectsync" || { echo "Run tconnectsync/install.sh first" >&2; exit 1; } ;;
  nightscout) ;;
  server|sync|all|bundled) test -f "$REPO/dist/cli.js" || { echo "Build first: npm install && npm run build" >&2; exit 1; } ;;
  *) echo "second argument must be server, sync, nightscout, tconnectsync, all, or bundled" >&2; exit 64 ;;
esac
case "$WHICH" in
  nightscout|bundled) test -x "$HOME/.diabetes-data/nightscout/runtime/mongodb/bin/mongod" || { echo "Run nightscout/install-runtime.sh first" >&2; exit 1; }
    mkdir -p "$HOME/.diabetes-data/nightscout/mongo" ;;
esac
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"

install_one() {
  label=$1
  plist="$HOME/Library/LaunchAgents/$label.plist"
  sed -e "s#REPLACE_NODE#$NODE#g" -e "s#REPLACE_REPO#$REPO#g" -e "s#REPLACE_HOME#$HOME#g" "$DIR/$label.plist" > "$plist.tmp"
  plutil -lint "$plist.tmp" >/dev/null
  if [ -f "$plist" ] && plutil -extract ProgramArguments json -o - "$plist" 2>/dev/null | grep -q '"--"'; then
    tier=$(plutil -extract ProcessType raw -o - "$plist.tmp")
    cp "$plist" "$plist.tmp"
    [ "$(plutil -extract ProcessType raw -o - "$plist" 2>/dev/null)" = "$tier" ] || plutil -replace ProcessType -string "$tier" "$plist.tmp"
    echo "Kept the wrapped program of $label; only ProcessType follows the example"
  fi
  if [ -f "$plist" ] && cmp -s "$plist.tmp" "$plist" && launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then
    rm -f "$plist.tmp"
    if [ "$(plutil -extract KeepAlive raw -o - "$plist" 2>/dev/null)" = true ] || [ "$(plutil -extract RunAtLoad raw -o - "$plist" 2>/dev/null)" = true ]; then
      launchctl kickstart -k "gui/$(id -u)/$label"
      echo "Restarted $label (plist unchanged)"
    else
      echo "Left $label as is (plist unchanged; runs new code on its next scheduled run)"
    fi
    return 0
  fi
  mv "$plist.tmp" "$plist"
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  i=0
  while launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1 && [ $i -lt 30 ]; do sleep 1; i=$((i + 1)); done
  i=0
  until launchctl bootstrap "gui/$(id -u)" "$plist" 2>/dev/null; do
    i=$((i + 1))
    [ $i -ge 5 ] && { echo "bootstrap failed for $label" >&2; exit 1; }
    sleep 2
  done
  echo "Loaded $label"
}

wait_for_nightscout() {
  attempts=0
  while [ "$attempts" -lt 60 ]; do
    if status=$(curl -q --noproxy '*' --proto '=http,https' --disallow-username-in-url \
      --silent --max-time 2 --output /dev/null --write-out '%{http_code}' -- "${1%/}/api/v1/status.json"); then
      case "$status" in
        200|401) return 0 ;;
      esac
    fi
    attempts=$((attempts + 1))
    sleep 1
  done
  echo "Nightscout did not answer with HTTP 200 or 401; bundled install stopped before starting the SQLite sync" >&2
  return 1
}

sync_env() { plutil -extract "EnvironmentVariables.$1" raw -o - "$HOME/Library/LaunchAgents/com.diabetes-sqlite.sync.plist" 2>/dev/null; }

case "$WHICH" in
  nightscout|bundled)
    if [ "$WHICH" = bundled ]; then
      db=$(sync_env DIABETES_DB_PATH) || db="$HOME/.diabetes-data/diabetes.sqlite"
      lock=$(sync_env DIABETES_SYNC_LOCK) || lock=${db%/*}/sync.lock
      mkdir -p "$(dirname "$lock")"
      exec 9>>"$lock"
      /usr/bin/lockf -t 300 9 || { echo "A running sync still holds $lock; bundled install stopped before restarting Nightscout" >&2; exit 1; }
    fi
    install_one com.diabetes-nightscout.mongod
    install_one com.diabetes-nightscout.server
    if [ "$WHICH" = bundled ]; then
      wait_for_nightscout "${3:-http://127.0.0.1:8425}"
      exec 9>&-
    fi
    ;;
esac
case "$WHICH" in
  server) install_one com.diabetes-mcp.server ;;
  sync) install_one com.diabetes-sqlite.sync ;;
  tconnectsync) install_one com.diabetes-tconnectsync.sync ;;
  all|bundled) install_one com.diabetes-mcp.server; install_one com.diabetes-sqlite.sync ;;
esac
