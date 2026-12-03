#!/usr/bin/env bash
# Installs the systemd user timer that runs the scheduler tick every five minutes for the
# workspace this harness belongs to, and records where the tick pushes the workspace's commits.
# Run it as yourself, with no sudo; running it again rewrites the units and the push address,
# for example after Node moved or the workspace's origin changed.
set -euo pipefail

fail() {
  echo "tick.sh: $*" >&2
  exit 1
}

harness="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
workspace="$(readlink -m "${1:-$harness/..}")"
[ -f "$workspace/agent.yaml" ] || fail "no workspace at $workspace"
node="$(node -p process.execPath)" || fail "node is not on PATH"
t3="$(command -v t3 || echo "$HOME/.t3/bin/t3")"
[ -x "$t3" ] || fail "the host application's command line is not at $t3"
for tool in flock age; do
  [ -x "/usr/bin/$tool" ] || [ -x "/usr/local/bin/$tool" ] || fail "$tool is not installed"
done
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
service="$units/personal-agent-tick.service"

# systemd reads %, $, quotes and backslashes in a unit file its own way.
for path in "$harness" "$workspace" "$node" "$t3" "${XDG_CONFIG_HOME:-}" "${XDG_STATE_HOME:-}"; do
  [[ "$path" =~ ^[A-Za-z0-9_./@+\ -]*$ ]] || fail "unsupported characters in the path $path"
done
if [ -f "$service" ] && ! grep -qF -- "--workspace \"$workspace\"" "$service"; then
  fail "$service already runs the tick for another workspace; remove it first"
fi

"$node" "$harness/tools/lib/push.ts" "$workspace"

mkdir -p "$units"
{
  echo "[Unit]"
  echo "Description=Personal agent scheduler tick"
  echo
  echo "[Service]"
  echo "Type=oneshot"
  echo "Environment=\"PATH=$(dirname "$node"):/usr/local/bin:/usr/bin\""
  echo "Environment=\"PERSONAL_AGENT_T3=$t3\""
  [ -z "${XDG_CONFIG_HOME:-}" ] || echo "Environment=\"XDG_CONFIG_HOME=$XDG_CONFIG_HOME\""
  [ -z "${XDG_STATE_HOME:-}" ] || echo "Environment=\"XDG_STATE_HOME=$XDG_STATE_HOME\""
  echo "ExecStart=\"$node\" \"$harness/tools/tick.ts\" --workspace \"$workspace\""
} > "$service"
{
  echo "[Unit]"
  echo "Description=Personal agent scheduler tick, every five minutes"
  echo
  echo "[Timer]"
  echo "OnCalendar=*:0/5"
  echo "AccuracySec=30s"
  echo "Persistent=true"
  echo
  echo "[Install]"
  echo "WantedBy=timers.target"
} > "$units/personal-agent-tick.timer"

systemctl --user daemon-reload
systemctl --user enable --now personal-agent-tick.timer
systemctl --user list-timers personal-agent-tick.timer --no-pager
