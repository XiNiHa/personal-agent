#!/usr/bin/env bash
# Installs the vault and sets up the owner's authenticator app, one step at a time. Run it as
# yourself from a terminal; it asks for sudo when a step needs root. Running it again updates
# the installed copy.
set -euo pipefail

# The authenticator seed is shown once during enrollment. On a terminal it stays on the screen;
# through a pipe or a redirection it would land in a file.
[[ -t 0 && -t 1 ]] || { echo "Run this in a terminal, without redirecting its input or output." >&2; exit 1; }

style() { tput "$@" 2>/dev/null || true; }
BOLD=$(style bold); DIM=$(style dim); RESET=$(style sgr0)
BLUE=$(style setaf 4); GREEN=$(style setaf 2); YELLOW=$(style setaf 3)

TOTAL_STAGES=4
STAGE=0

# Each stage starts on a cleared screen, so that only the current step is in view.
wipe() { printf '\033[2J\033[3J\033[H'; }
stage() {
  wipe
  STAGE=$((STAGE + 1))
  printf '\n%s%s▸ Stage %s/%s · %s%s\n' "$BOLD" "$BLUE" "$STAGE" "$TOTAL_STAGES" "$1" "$RESET"
}
say() { printf '  %s\n' "$1"; }
step() { printf '  %s•%s %s\n' "$BLUE" "$RESET" "$1"; }
note() { printf '  %s%s%s\n' "$DIM" "$1" "$RESET"; }
warn() { printf '  %s⚠ %s%s\n' "$YELLOW" "$1" "$RESET"; }
pause() {
  printf '  %s%s%s ' "$DIM" "${1:-Press Enter to continue}" "$RESET"
  read -r _ || true
}
confirm() {
  local reply=""
  printf '  %s? %s [y/N]%s ' "$YELLOW" "$1" "$RESET"
  read -r reply || true
  [[ "$reply" =~ ^[Yy] ]]
}

# The whole script is one function, so that bash has read all of it before the first prompt.
main() {

local harness lib=/usr/local/lib/personal-agent-vault state=/var/lib/personal-agent-vault
local unit=personal-agent-vault.socket out uri
harness="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
local -a vault=(sudo -u personal-agent-vault env "STATE_DIRECTORY=$state" /usr/bin/node "$lib/vault.ts")

# ── Stage 1: what is about to happen ──────────────────────────────────────
stage "Before installing"
say "The vault keeps secrets that an agent gets only after you type a code from"
say "your authenticator app. It runs as its own system account, so nothing that"
say "runs as you, agents included, can read what it stores."
say ""
say "With sudo, this script:"
step "creates the system account personal-agent-vault"
step "copies vault/vault.ts to $lib, owned by root"
step "installs a systemd socket at /run/personal-agent-vault.sock that only you can open"
step "sets up your authenticator app"
note "Run it again after the harness changes vault/ to update the installed copy."
say ""
[[ $EUID -ne 0 ]] || { warn "Run this as yourself, not as root; it asks for sudo when needed."; exit 1; }
for tool in sudo systemctl systemd-sysusers; do
  command -v "$tool" >/dev/null || { warn "$tool is missing."; exit 1; }
done
/usr/bin/node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 24 || (a === 24 && b >= 2) ? 0 : 1)' ||
  { warn "The vault needs Node 24.2 or newer at /usr/bin/node (your distribution's package)."; exit 1; }
[[ -d "$harness/node_modules" ]] || { warn "Run pnpm install in $harness first."; exit 1; }
confirm "Install the vault for the account $(id -un)?" || exit 1

# ── Stage 2: root-owned program, account and units ────────────────────────
stage "Install"
sudo install -d -m 0755 "$lib"
sudo install -m 0644 "$harness/vault/vault.ts" "$lib/vault.ts"
sudo install -D -m 0644 "$harness/vault/personal-agent-vault.conf" /etc/sysusers.d/personal-agent-vault.conf
sudo systemd-sysusers /etc/sysusers.d/personal-agent-vault.conf
sudo install -m 0644 "$harness/vault/personal-agent-vault@.service" /etc/systemd/system/
sed "s/@OWNER@/$(id -u)/" "$harness/vault/$unit" | sudo install -m 0644 /dev/stdin "/etc/systemd/system/$unit"
sudo install -d -o personal-agent-vault -g personal-agent-vault -m 0700 "$state"
sudo systemctl daemon-reload
sudo systemctl enable "$unit"
sudo systemctl restart "$unit"
step "installed and listening"
pause

# ── Stage 3: the authenticator app ────────────────────────────────────────
stage "Authenticator app"
# The seed must not reach a command line, an environment or a trace, where other processes or
# a log could read it. It passes through these two variables and a pipe, and leaves the screen
# when this stage ends, also when the stage is interrupted.
set +x
export -n out uri
trap wipe EXIT
if out="$("${vault[@]}" enroll 2>&1)"; then
  :
elif [[ "$out" == *"Already enrolled"* ]]; then
  out=""
  say "The vault already has an authenticator set up."
  warn "Replacing it makes the entry in your app stop working. Stored secrets stay."
  if confirm "Replace it with a new one?" && ! out="$("${vault[@]}" enroll --replace 2>&1)"; then
    warn "Enrollment failed: $out"
    exit 1
  fi
else
  warn "Enrollment failed: $out"
  exit 1
fi
if [[ "$out" == *otpauth://* ]]; then
  uri="otpauth://${out#*otpauth://}"
  uri="${uri%%[[:space:]]*}"
  out=""
  warn "Whoever sees what follows can make codes. Keep the screen to yourself."
  if command -v qrencode >/dev/null; then
    step "Scan this with your authenticator app:"
    printf '%s' "$uri" | qrencode -t ansiutf8
  else
    step "Add an account by hand in your authenticator app (time-based, 6 digits):"
    say "name: Personal Agent Vault"
    say "key:  ${uri##*secret=}"
    note "With qrencode installed, this script shows a QR code instead."
  fi
  pause "Press Enter once the app shows a code"
  uri=""
elif [[ -n "$out" ]]; then
  warn "Enrollment printed no authenticator address."
  exit 1
fi
wipe
trap - EXIT

# ── Stage 4: one real request ─────────────────────────────────────────────
stage "Check"
say "One request with a code from your app, to see the whole path working."
note "A code works once, and ten wrong codes lock the vault for a day."
until /usr/bin/node "$harness/tools/vault.ts" check; do
  warn "The vault did not accept that."
  confirm "Try again with the next code?" || exit 1
done
say ""
step "To store a secret:  /usr/bin/node $harness/tools/vault.ts set NAME"
note "It asks for the value without showing it, then for a code."
step "To see the names:   /usr/bin/node $harness/tools/vault.ts list"
note "Agent sessions that were already running reach the vault after a restart."
pause

printf '\n%s%s  ✓ The vault is installed%s\n\n' "$BOLD" "$GREEN" "$RESET"
}

main "$@"; exit
