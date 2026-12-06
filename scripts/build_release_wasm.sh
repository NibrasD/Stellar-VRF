#!/usr/bin/env bash
# Build the release WASM of the VRF contract so that its SHA-256 is the same on
# every machine.
#
# Without the two --remap-path-prefix flags below, rustc embeds the absolute
# path of the cargo registry (inside panic locations of dependencies) in the
# WASM, so the same commit built under /home/alice and under /home/runner gives
# two different hashes. With them, the hash depends only on the commit and on
# the pinned toolchain (rust-toolchain.toml).
#
# Usage: scripts/build_release_wasm.sh        (from anywhere inside the repository)
# Prints the SHA-256 and the path of the WASM.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CARGO_HOME_DIR="${CARGO_HOME:-$HOME/.cargo}"
CARGO_HOME_DIR="$(cd "$CARGO_HOME_DIR" && pwd)"

if [ -n "${RUSTFLAGS:-}" ] || [ -n "${CARGO_ENCODED_RUSTFLAGS:-}" ]; then
  echo "error: RUSTFLAGS is set in this shell; unset it so the build is the reference build" >&2
  exit 1
fi

cd "$ROOT/soroban-contract"
RUSTFLAGS="--remap-path-prefix=$CARGO_HOME_DIR=/cargo --remap-path-prefix=$ROOT=/src" \
  cargo build --release --locked --target wasm32v1-none

WASM="$ROOT/soroban-contract/target/wasm32v1-none/release/soroban_vrf_oracle.wasm"
if grep -a -q -e "$CARGO_HOME_DIR" -e "$ROOT" "$WASM"; then
  echo "error: the WASM still contains a path of this machine" >&2
  exit 1
fi
python3 "$ROOT/scripts/check_immutable_wasm.py" "$WASM"
sha256sum "$WASM"
