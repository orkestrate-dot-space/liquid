#!/bin/sh
# Installs Liquid (a single zero-dependency Rust binary), or updates it in place:
#   curl -fsSL https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.sh | sh
# With the link of an app, installs Liquid if needed and then installs that app:
#   curl -fsSL https://github.com/orkestrate-dot-space/liquid/releases/latest/download/install.sh | sh -s -- ann/notes
#
# Environment variables:
#   LIQUID_VERSION=v0.2.0   installs that version instead of the newest
#   LIQUID_BIN=/some/bin    puts liquid there instead of ~/.local/bin
set -eu

repo="https://github.com/orkestrate-dot-space/liquid"
bin="${LIQUID_BIN:-$HOME/.local/bin}"
app="${1:-}"

stop() { echo "liquid: $1" >&2; exit 1; }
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

part=$(mktemp -d)
trap 'rm -rf "$part"' EXIT

if [ -n "${LIQUID_FROM:-}" ]; then
  url="$LIQUID_FROM/liquid-$os-$arch.tar.gz"
elif [ -n "${LIQUID_VERSION:-}" ]; then
  url="$repo/releases/download/$LIQUID_VERSION/liquid-$os-$arch.tar.gz"
else
  url="$repo/releases/latest/download/liquid-$os-$arch.tar.gz"
fi

if [ -z "$app" ] || ! command -v liquid >/dev/null 2>&1; then
  mkdir -p "$bin"
  echo "Downloading Liquid ($os-$arch)..."
  curl -fsSL --retry 3 "$url" -o "$part/liquid.tar.gz" || stop "could not download $url"
  tar -xzf "$part/liquid.tar.gz" -C "$part"
  mv "$part/liquid" "$bin/liquid"
  chmod 755 "$bin/liquid"
  echo "Installed Liquid in $bin/liquid"
fi

export PATH="$bin:$PATH"
if [ -n "$app" ]; then
  exec "$bin/liquid" install "$@"
fi

case ":$PATH:" in
  *":$bin:"*) ;;
  *) echo "Add $bin to your PATH to run \`liquid\` from anywhere." ;;
esac
