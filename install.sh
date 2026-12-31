#!/bin/sh
# Installs Liquid (a single zero-dependency Rust binary), or updates it in place:
#   curl -fsSL https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.sh | sh
# With the link of an app, installs Liquid if needed and then installs that app:
#   curl -fsSL https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.sh | sh -s -- ann/notes
#
# Environment variables:
#   LIQUID_VERSION=v0.4.0   installs that version instead of the newest
#   LIQUID_BIN=/some/bin    puts liquid there instead of ~/.local/bin
#   LIQUID_NO_PATH=1        leaves your shell's settings alone
set -eu

repo="https://github.com/orkestrate-dot-space/liquid"
bin="${LIQUID_BIN:-$HOME/.local/bin}"
if [ "${1:-}" = "--" ]; then shift; fi
app="${1:-}"

stop() { echo "liquid: $1" >&2; exit 1; }

# Puts a folder on the PATH of the terminals that are opened from now on.
add_to_path() {
  quiet="${2:-}"
  line="export PATH=\"$1:\$PATH\""
  case "$(basename "${SHELL:-sh}")" in
    zsh) file="${ZDOTDIR:-$HOME}/.zshrc" ;;
    # A new terminal on a Mac reads the first of these that is there, and never .bashrc.
    bash) if [ "$os" = mac ]; then file="$HOME/.bash_profile"; [ -e "$file" ] || file="$HOME/.profile"; else file="$HOME/.bashrc"; fi ;;
    fish) file="${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/liquid.fish"; line="set -gx PATH \"$1\" \$PATH" ;;
    *) file="$HOME/.profile" ;;
  esac
  if [ -n "${LIQUID_NO_PATH:-}" ]; then
    [ -n "$quiet" ] || echo "$1 is not on your PATH. Add this to your shell's settings:"
  elif grep -qsF "$line" "$file" || { mkdir -p "$(dirname "$file")" && printf '\n# Liquid\n%s\n' "$line" >> "$file"; } 2>/dev/null; then
    [ -n "$quiet" ] || echo "$1 is on your PATH in every terminal you open from now on (set in $file). For this one, run:"
  else
    [ -n "$quiet" ] || echo "$file cannot be written. Add this to your shell's settings:"
  fi
  echo "  $line"
}

verify_checksum() {
  sums=$1 archive=$2 asset=$3
  expected=
  while read -r hash name; do
    name=${name#\*}
    if [ "$name" = "$asset" ]; then expected=$hash; break; fi
  done < "$sums"
  [ -n "$expected" ] || stop "no checksum for $asset in SHA256SUMS"
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$archive" | cut -d' ' -f1)
  elif command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 "$archive" | cut -d' ' -f1)
  else
    stop "sha256sum or shasum is needed to verify $asset"
  fi
  [ "$actual" = "$expected" ] || stop "checksum mismatch for $asset: expected $expected, got $actual"
}

# All of it is read before any of it runs.
main() {
command -v curl >/dev/null 2>&1 || stop "curl is needed to download Liquid"
command -v tar >/dev/null 2>&1 || stop "tar is needed to unpack Liquid"

os=$(uname -s)
arch=$(uname -m)
case "$os" in
  Linux) os="linux" ;;
  Darwin) os="mac" ;;
  *) stop "Liquid has no prebuilt binary for $os" ;;
esac
case "$arch" in
  x86_64|amd64) arch="x64" ;;
  arm64|aarch64) arch="arm64" ;;
  *) stop "Liquid has no prebuilt binary for $arch" ;;
esac

if [ -n "${LIQUID_FROM:-}" ]; then
  base="$LIQUID_FROM"
elif [ -n "${LIQUID_VERSION:-}" ]; then
  base="$repo/releases/download/$LIQUID_VERSION"
else
  base="$repo/releases/latest/download"
fi
url="$base/liquid-$os-$arch.tar.gz"

had=$(command -v liquid || true)
if [ -z "$had" ] && [ -x "$bin/liquid" ]; then had="$bin/liquid"; fi
if [ -z "${LIQUID_BIN:-}" ] && [ -n "$had" ]; then
  had_dir=$(dirname "$had")
  if [ -w "$had_dir" ]; then bin="$had_dir"; fi
fi
mkdir -p "$bin"
part=$(mktemp -d "$bin/.liquid-XXXXXX")
trap 'rm -rf "$part"' EXIT
old=
if [ -n "$had" ]; then old=$("$had" --version 2>/dev/null || echo unknown); fi
# Liquid before 0.4.0 needs replacing before it can install an app.
old_too_old=
case "$old" in
  0.*)
    old_minor=${old#0.}
    old_minor=${old_minor%%.*}
    case "$old_minor" in
      ''|*[!0-9]*) ;;
      *) if [ "$old_minor" -lt 4 ]; then old_too_old=1; fi ;;
    esac
    ;;
esac
show_help=
if [ -z "$app" ] || [ -z "$had" ] || [ -n "$old_too_old" ]; then
  [ -n "$app" ] || echo "Downloading Liquid ($os-$arch)..."
  curl -fsSL --retry 3 "$url" -o "$part/liquid.tar.gz" || stop "could not download $url"
  sums="$part/SHA256SUMS"
  if curl -fsSL --retry 3 "$base/SHA256SUMS" -o "$sums" 2>/dev/null; then
    verify_checksum "$sums" "$part/liquid.tar.gz" "liquid-$os-$arch.tar.gz"
  elif [ -z "${LIQUID_FROM:-}" ]; then
    stop "could not download $base/SHA256SUMS"
  fi
  tar -xzf "$part/liquid.tar.gz" -C "$part"
  chmod 755 "$part/liquid"
  mv "$part/liquid" "$bin/liquid"
  had="$bin/liquid"
  if [ -z "$app" ]; then
    new_version=$("$bin/liquid" --version 2>/dev/null || echo unknown)
    if [ -n "$old" ]; then
      echo "Updated liquid $old -> $new_version in $bin/liquid"
      if [ "$old" != "$new_version" ]; then
        echo "Running apps stay on $old until stopped (liquid <app> stop) and restarted."
      fi
    else
      echo "Installed liquid $new_version to $bin/liquid"
      show_help=1
    fi
  fi
fi

# Commands of apps go to ~/.local/bin, also when Liquid itself is somewhere else.
new=
for d in "$bin" "$HOME/.local/bin"; do
  case ":$PATH:$new:" in *":$d:"*) ;; *) new="${new:+$new:}$d" ;; esac
done
if [ -n "$app" ]; then PATH="${new:+$new:}$PATH" "$had" install "$@"; fi
if [ -n "$new" ]; then
  if [ -n "$app" ]; then add_to_path "$new" quiet; else echo; add_to_path "$new"; fi
fi
[ -z "$show_help" ] || echo "Run 'liquid --help' to get started"
}
main "$@"
