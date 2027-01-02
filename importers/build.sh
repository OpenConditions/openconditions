#!/bin/sh
# Builds the native importers into importers/dist, one directory for each
# platform, with the licences of what is linked into them:
#
#   importers/build.sh [linux-arm64-static] [linux-x64-static]
#
# Every platform is built from any machine with the pinned Rust toolchain.
# Without one, as on a Mac, it builds in the image services/ingest/Dockerfile
# pins, and keeps the toolchain and the crates in ~/.cache/openconditions-native.
set -eu
cd "$(dirname "$0")"

[ $# -gt 0 ] || set -- linux-arm64-static linux-x64-static

if ! command -v cargo >/dev/null 2>&1; then
  command -v docker >/dev/null 2>&1 || {
    echo "importers/build.sh needs cargo or Docker" >&2
    exit 1
  }
  image=$(sed -n 's/^FROM .*\(rust:[^ ]*\) AS .*/\1/p' ../services/ingest/Dockerfile)
  cache="${XDG_CACHE_HOME:-$HOME/.cache}/openconditions-native"
  # Every checkout is built at one path, and Cargo tells a changed source by its
  # date alone: with a directory in common it would hand out another one's build.
  target="$cache/target-$(printf %s "$PWD" | cksum | cut -d ' ' -f 1)"
  mkdir -p "$target" "$cache/registry" dist
  exec docker run --rm --cpus="${CPUS:-2}" --memory=3g \
    -v "$PWD:/importers:ro" -v "$PWD/dist:/importers/dist" \
    -v "$target:/target" -v "$cache/registry:/usr/local/cargo/registry" \
    -e CARGO_TARGET_DIR=/target -e NATIVE_OWNER="$(id -u):$(id -g)" \
    "$image" /importers/build.sh "$@"
fi

target_dir="${CARGO_TARGET_DIR:-$PWD/target}"
# No path of this machine is in the executables.
flags="--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$PWD=/importers"
flags="$flags --remap-path-prefix=$(rustc --print sysroot)=/rust"
for platform in "$@"; do
  case "$platform" in
    linux-arm64-static) target=aarch64-unknown-linux-musl ;;
    linux-x64-static) target=x86_64-unknown-linux-musl ;;
    *) echo "unknown platform $platform" >&2 && exit 1 ;;
  esac
  cargo build --release --locked --target "$target" --config "target.$target.rustflags=[$(
    for flag in $flags; do printf '"%s",' "$flag"; done
  )]"
  mkdir -p "dist/$platform"
  # A family's executable has its crate's name, the domain first.
  cp "$target_dir/$target/release/roads-datex2-measured" "dist/$platform/"
  # What the Node readers run under.
  cp "$target_dir/$target/release/confine" "dist/$platform/"
done
python3 notices.py > dist/native-notices.txt
[ -z "${NATIVE_OWNER:-}" ] || chown -R "$NATIVE_OWNER" dist
(cd dist && sha256sum ./*/*)
