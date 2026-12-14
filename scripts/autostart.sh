#!/usr/bin/env bash
# Enable/disable autostart of the Model Usage Monitor server at login (macOS LaunchAgent).
#
# Usage:
#   scripts/autostart.sh enable    install + load the LaunchAgent, start the server now
#   scripts/autostart.sh disable   unload the LaunchAgent, remove the plist
#   scripts/autostart.sh status    show installed / loaded / healthy state (default)
#
# The service starts at login (RunAtLoad) and is restarted by launchd if it crashes
# (KeepAlive on non-zero exit — a clean `npm start`-style stop is respected).
set -euo pipefail

LABEL="com.${USER:-local}.model-usage-monitor"
OLD_LABEL="com.${USER:-local}.ai-usage-monitor"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$HOME/Library/Logs"
LOG_FILE="$LOG_DIR/model-usage-monitor.log"
DOMAIN="gui/$(id -u)"
PORT="${PORT:-4310}"
HEALTH_URL="http://127.0.0.1:$PORT/health"

usage() {
  sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

wait_health() {
  local tries="${1:-15}"
  local i
  for i in $(seq "$tries"); do
    if curl -sf -m 2 "$HEALTH_URL" >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  return 1
}

# Only the LISTENING process matters — client connections (browsers, preview panes)
# also show up in plain `lsof -i :PORT` and must not be treated as port holders.
port_pids() { lsof -ti ":$PORT" -sTCP:LISTEN 2>/dev/null || true; }

wait_port_free() {
  local secs="${1:-10}" i
  for i in $(seq "$secs"); do
    [ -z "$(port_pids)" ] && return 0
    sleep 1
  done
  return 1
}

pid_cwd() { lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1; }

pid_is_ours() {
  local pid="$1" cmd cwd
  cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  cwd="$(pid_cwd "$pid")"
  [[ "$cmd" == *"$ROOT_DIR/server.js"* || "$cwd" == "$ROOT_DIR" ]]
}

# Stop a manually-started instance so launchd can bind the port. Refuses to touch
# processes that are not this project's server.
stop_manual_server() {
  local pids pid ours=0 foreign=0
  pids="$(port_pids)"
  [ -z "$pids" ] && return 0
  for pid in $pids; do
    if pid_is_ours "$pid"; then ours=$((ours + 1)); else foreign=$((foreign + 1)); fi
  done
  if [ "$foreign" -gt 0 ]; then
    echo "error: port $PORT is held by a different process (pid: $(port_pids | tr '\n' ' ')) — stop it first" >&2
    return 1
  fi
  echo "→ stopping manually-started server (pid: $(echo $pids | tr '\n' ' '))…"
  for pid in $pids; do kill "$pid" 2>/dev/null || true; done
  local i
  for i in 1 2 3 4 5; do
    [ -z "$(port_pids)" ] && return 0
    sleep 1
  done
  echo "error: could not stop the manual server on port $PORT" >&2
  return 1
}

cmd_enable() {
  local node_bin node_dir
  node_bin="$(command -v node || true)"
  if [ -z "$node_bin" ]; then
    echo "error: node not found on PATH" >&2
    exit 1
  fi
  node_dir="$(dirname "$node_bin")"

  # Migrate from the previous label (app renamed to Model Usage Monitor).
  local old_plist="$HOME/Library/LaunchAgents/$OLD_LABEL.plist"
  if launchctl print "$DOMAIN/$OLD_LABEL" >/dev/null 2>&1 || [ -f "$old_plist" ]; then
    echo "→ migrating from previous label $OLD_LABEL…"
    launchctl bootout "$DOMAIN/$OLD_LABEL" 2>/dev/null || true
    [ -f "$old_plist" ] && rm "$old_plist"
    wait_port_free 10 || true
  fi

  if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
    echo "→ unloading existing service (re-enable)…"
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    wait_port_free 10 || true
  fi

  stop_manual_server

  mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"
  cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$node_bin</string>
    <string>$ROOT_DIR/server.js</string>
    <string>--no-open</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$ROOT_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$node_dir:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>$LOG_FILE</string>
  <key>StandardErrorPath</key>
  <string>$LOG_FILE</string>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
EOF

  echo "→ installing LaunchAgent: $PLIST"
  launchctl bootstrap "$DOMAIN" "$PLIST"
  if ! wait_health 15; then
    echo "→ service did not come up cleanly, trying kickstart…"
    launchctl kickstart "$DOMAIN/$LABEL" 2>/dev/null || true
    if ! wait_health 15; then
      echo "error: server did not become healthy — check $LOG_FILE" >&2
      exit 1
    fi
  fi

  echo "✓ autostart ENABLED — the server now starts at login and restarts if it crashes."
  echo "  dashboard: http://127.0.0.1:$PORT"
  echo "  logs:      $LOG_FILE"
  echo "  note: macOS may prompt for keychain access to 'Claude Code-credentials' on first"
  echo "        run — click Always Allow so the Claude limits panel can read your login."
}

cmd_disable() {
  local removed=0
  if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
    echo "→ unloading service…"
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    removed=1
  fi
  if [ -f "$PLIST" ]; then
    rm "$PLIST"
    echo "✓ removed $PLIST"
  fi
  if [ "$removed" = 1 ] || [ -f "$PLIST" ]; then
    echo "✓ autostart DISABLED — the server will not start at login."
    echo "  (any instance managed by the service was stopped; run \`npm start\` to run it manually)"
  else
    echo "· nothing to disable — no LaunchAgent installed."
  fi
}

cmd_status() {
  local installed=no loaded=no healthy=no pid=""
  [ -f "$PLIST" ] && installed=yes
  if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
    loaded=yes
    pid="$(launchctl print "$DOMAIN/$LABEL" 2>/dev/null | awk '/^[[:space:]]*pid = /{print $3; exit}')"
  fi
  curl -sf -m 2 "$HEALTH_URL" >/dev/null 2>&1 && healthy=yes

  local autostart=DISABLED
  [ "$loaded" = yes ] && [ "$installed" = yes ] && autostart=ENABLED

  echo "autostart:       $autostart"
  echo "plist installed: $installed  ($PLIST)"
  echo "launchd service: $loaded${pid:+ (pid $pid)}"
  echo "server healthy:  $healthy  ($HEALTH_URL)"
}

case "${1:-status}" in
  enable) cmd_enable ;;
  disable) cmd_disable ;;
  status) cmd_status ;;
  -h | --help | help) usage ;;
  *)
    echo "error: unknown command '$1'" >&2
    usage
    exit 1
    ;;
esac