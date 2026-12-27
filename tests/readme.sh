#!/usr/bin/env bash
# Smoke-tests the installed release binary on a clean machine without Liquid or Bun:
#   tests/readme.sh ADDRESS
# where ADDRESS serves install.sh and liquid-<os>-<arch>.tar.gz.
set -euo pipefail
from=$1
home=$(mktemp -d); cd "$home"
clean=(env -i HOME="$home" SHELL=/bin/bash LIQUID_FROM="$from" PATH="/usr/bin:/bin" TERM=dumb)
says() { grep -qF -- "$1" out || { echo "MISSING: $1"; cat out; exit 1; }; echo "ok: $1"; }

# 1. Install Liquid with zero external runtime (no Bun installed).
"${clean[@]}" bash -c "curl -fsSL '$from/install.sh' | sh" > out 2>&1 || { cat out; exit 1; }
cat out
says 'Installed Liquid'
[ ! -e "$home/.bun" ] || { echo 'Bun should not be installed'; exit 1; }

run() { "${clean[@]}" PATH="$home/.local/bin:/usr/bin:/bin" bash -euc "$1" > out 2>&1 || { cat out; exit 1; }; }

# 2. Form A direct starter works offline with zero Bun (Python or POSIX sh).
run "liquid --version"
run "liquid list"; says 'No apps yet.'
run "liquid init hello && cd hello && ./hello hi && ./hello stop"; says 'hello world'

# 3. Re-running installer upgrades cleanly in place.
"${clean[@]}" bash -c "curl -fsSL '$from/install.sh' | sh" > out 2>&1 || { cat out; exit 1; }
says 'Installed Liquid'

# 4. Someone without Liquid installs the shared Git app directly via install.sh.
(cd hello && git init -q && git add -A && git -c user.name=maker -c user.email=maker@localhost commit -qm first)
app="$home/hello"
user=(env -i HOME="$home/user" SHELL=/bin/bash LIQUID_FROM="$from" TERM=dumb)
mkdir -p "$home/user"
"${user[@]}" PATH="/usr/bin:/bin" bash -c "curl -fsSL '$from/install.sh' | sh -s -- '$app'" > out 2>&1 || { cat out; exit 1; }
cat out
says 'Installed hello.'
"${user[@]}" PATH="$home/user/.local/bin:/usr/bin:/bin" bash -euc "hello hi && hello uninstall --help && liquid uninstall hello --yes" > out 2>&1 || { cat out; exit 1; }
says 'hello world'
says 'Uninstalled hello'
echo "all release smoke checks passed on $(uname -sm)"
