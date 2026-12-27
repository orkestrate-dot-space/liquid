#!/usr/bin/env bash
# Makes target/release/liquid: Liquid in one zero-dependency Rust binary. Needs only Rust.
set -euo pipefail
cd "$(dirname "$0")"
cargo build --release "$@"
