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
says 'Installed liquid'
path_at=$(grep -nF -m1 'export PATH=' out | cut -d: -f1 || true)
help_at=$(grep -nF -m1 "Run 'liquid --help' to get started" out | cut -d: -f1 || true)
[ -n "$path_at" ] && [ -n "$help_at" ] && [ "$path_at" -lt "$help_at" ] || { echo 'the PATH hint should come before the help line'; cat out; exit 1; }
echo 'ok: PATH hint comes before help'
[ ! -e "$home/.bun" ] || { echo 'Bun should not be installed'; exit 1; }

# What someone gets who opens a new terminal afterwards, with nothing else done. On a Mac that is a login shell, which reads
# .profile and not .bashrc.
if [ "$(uname -s)" = Darwin ]; then new=-lic; settings=.profile; else new=-ic; settings=.bashrc; fi
fresh() { env -i HOME="$1" SHELL=/bin/bash PATH="/usr/bin:/bin" TERM=dumb bash "$new" "$2" > out 2>&1 || { cat out; exit 1; }; }
fresh "$home" 'liquid --version'; echo 'ok: a new terminal finds liquid'
# The shell that a Mac comes with.
if [ "$(uname -s)" = Darwin ]; then
  mkdir "$home/zsh"
  env -i HOME="$home/zsh" SHELL=/bin/zsh LIQUID_FROM="$from" PATH="/usr/bin:/bin" TERM=dumb sh -c "curl -fsSL '$from/install.sh' | sh" > out 2>&1 || { cat out; exit 1; }
  env -i HOME="$home/zsh" SHELL=/bin/zsh PATH="/usr/bin:/bin" TERM=dumb zsh -lic 'liquid --version' > out 2>&1 || { cat out; exit 1; }
  echo 'ok: a new terminal with zsh finds liquid'
fi

run() { "${clean[@]}" PATH="$home/.local/bin:/usr/bin:/bin" bash -euc "$1" > out 2>&1 || { cat out; exit 1; }; }

# 2. Form A direct starter works offline with zero Bun (Python or POSIX sh).
run "liquid --version"
run "liquid list"; says 'No apps yet.'
run "liquid init hello && cd hello && ./hello hi && ./hello stop"; says 'hello world'

# 3. Re-running installer upgrades cleanly in place.
"${clean[@]}" bash -c "curl -fsSL '$from/install.sh' | sh" > out 2>&1 || { cat out; exit 1; }
says 'Updated liquid'
[ "$(grep -c '.local/bin' "$home/$settings")" = 1 ] || { echo 'the PATH was added twice'; cat "$home/$settings"; exit 1; }

# 4. Someone without Liquid installs the shared Git app directly via install.sh.
(cd hello && git init -q && git add -A && git -c user.name=maker -c user.email=maker@localhost commit -qm first)
app="$home/hello"
user=(env -i HOME="$home/user" SHELL=/bin/bash LIQUID_FROM="$from" TERM=dumb)
mkdir -p "$home/user"
"${user[@]}" PATH="/usr/bin:/bin" bash -c "curl -fsSL '$from/install.sh' | sh -s -- '$app'" > out 2>&1 || { cat out; exit 1; }
cat out
says 'Installed hello.'
says 'export PATH='
fresh "$home/user" 'hello hi'; says 'hello world'
"${user[@]}" PATH="$home/user/.local/bin:/usr/bin:/bin" bash -euc "hello hi && hello uninstall --help && liquid uninstall hello --yes" > out 2>&1 || { cat out; exit 1; }
says 'hello world'
says 'Uninstalled hello'

# 5. The same for someone who has Liquid in another place, which stays the only one.
mkdir -p "$home/other/bin" && cp "$home/.local/bin/liquid" "$home/other/bin/"
env -i HOME="$home/other" SHELL=/bin/bash LIQUID_FROM="$from" TERM=dumb PATH="$home/other/bin:/usr/bin:/bin" bash -c "curl -fsSL '$from/install.sh' | sh -s -- '$app'" > out 2>&1 || { cat out; exit 1; }
says 'Installed hello.'
[ ! -e "$home/other/.local/bin/liquid" ] || { echo 'a second Liquid was installed'; exit 1; }
env -i HOME="$home/other" PATH="$home/other/bin:/usr/bin:/bin" "$home/other/bin/liquid" uninstall hello --yes > /dev/null
echo "all release smoke checks passed on $(uname -sm)"
