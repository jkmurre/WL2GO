#!/usr/bin/env bash
# Builds XARA (an open-source, VARA-compatible HF/FM modem) from upstream
# source and vendors the binary into resources/bin/.
#
# Upstream is the maintained fork github.com/Tom-Neverwinter/xara-streisand
# (MIT). It needs no system libraries on macOS: audio goes through CoreAudio,
# and the binary links only system frameworks.
#
# Everything applied on top of upstream lives in vendor/xara/ as a small patch
# series, keeping the upstream checkout pristine and the delta auditable. The
# Rust toolchain is pinned in vendor/xara/RUST_TOOLCHAIN and installed through
# rustup if it is missing, so the build does not float with whatever Rust is on
# the machine.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENDOR_DIR="$REPO_ROOT/vendor/xara"
BUILD_DIR="$REPO_ROOT/.build/xara"

XARA_VERSION="${XARA_VERSION:-$(cat "$VENDOR_DIR/XARA_VERSION")}"
# Tags can be moved; commits cannot. XARA_COMMIT is the commit the tag pointed
# at when we last reviewed it, so a retagged upstream fails the build.
XARA_COMMIT="${XARA_COMMIT:-$(cat "$VENDOR_DIR/XARA_COMMIT")}"
RUST_TOOLCHAIN="${RUST_TOOLCHAIN:-$(cat "$VENDOR_DIR/RUST_TOOLCHAIN")}"

XARA_REPO="https://github.com/Tom-Neverwinter/xara-streisand.git"

# rustup installs into ~/.cargo/bin without touching the shell profile.
export PATH="$HOME/.cargo/bin:$PATH"

for tool in git rustup; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "error: $tool not found." >&2
    [ "$tool" = "rustup" ] && echo "       Install it from https://rustup.rs (sh rustup-init.sh -y --no-modify-path --profile minimal)." >&2
    exit 1
  }
done

case "$(uname -s)" in
  Darwin) NODE_PLATFORM="darwin" ;;
  Linux)  NODE_PLATFORM="linux" ;;
  MINGW*|MSYS*|CYGWIN*) NODE_PLATFORM="win32" ;;
  *) echo "error: unsupported OS $(uname -s)" >&2; exit 1 ;;
esac

case "$(uname -m)" in
  arm64|aarch64) NODE_ARCH="arm64" ;;
  x86_64|amd64)  NODE_ARCH="x64" ;;
  *) echo "error: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac

EXE_NAME="xara"
[ "$NODE_PLATFORM" = "win32" ] && EXE_NAME="xara.exe"

OUT_DIR="$REPO_ROOT/resources/bin/$NODE_PLATFORM/$NODE_ARCH"
OUT_PATH="$OUT_DIR/$EXE_NAME"

echo "==> Building XARA $XARA_VERSION for $NODE_PLATFORM/$NODE_ARCH (Rust $RUST_TOOLCHAIN)"

if ! rustup run "$RUST_TOOLCHAIN" rustc --version >/dev/null 2>&1; then
  echo "==> Installing Rust $RUST_TOOLCHAIN"
  rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal 2>&1 | sed 's/^/    /'
fi

current=""
[ -d "$BUILD_DIR/.git" ] && current="$(git -C "$BUILD_DIR" describe --tags --exact-match 2>/dev/null || echo "")"
if [ "$current" = "$XARA_VERSION" ]; then
  echo "==> Reusing cached xara at $XARA_VERSION"
  git -C "$BUILD_DIR" checkout -q -- .
  git -C "$BUILD_DIR" clean -fdq -- crates
else
  echo "==> Cloning $XARA_REPO at $XARA_VERSION"
  rm -rf "$BUILD_DIR"
  mkdir -p "$(dirname "$BUILD_DIR")"
  git clone --depth 1 --branch "$XARA_VERSION" "$XARA_REPO" "$BUILD_DIR" 2>&1 | sed 's/^/    /'
fi

head="$(git -C "$BUILD_DIR" rev-parse HEAD)"
if [ "$head" != "$XARA_COMMIT" ]; then
  echo "error: xara tag $XARA_VERSION is at $head, expected $XARA_COMMIT." >&2
  echo "       Upstream may have moved the tag. Review the change before updating the pin." >&2
  exit 1
fi

echo "==> Applying WL2GO patches"
for patch in "$VENDOR_DIR"/patches/*.patch; do
  [ -e "$patch" ] || continue
  echo "    $(basename "$patch")"
  git -C "$BUILD_DIR" apply "$patch"
done

echo "==> Compiling"
(
  cd "$BUILD_DIR"
  rustup run "$RUST_TOOLCHAIN" cargo build --release --locked -p xara > /tmp/wl2go-xara-build.log 2>&1 || {
    tail -30 /tmp/wl2go-xara-build.log >&2
    exit 1
  }
)

mkdir -p "$OUT_DIR"
cp "$BUILD_DIR/target/release/$EXE_NAME" "$OUT_PATH"
chmod +x "$OUT_PATH"
echo "$XARA_VERSION" > "$REPO_ROOT/resources/bin/XARA_VERSION"

echo "==> Built $(du -h "$OUT_PATH" | cut -f1) -> ${OUT_PATH#"$REPO_ROOT"/}"

# shellcheck source=scripts/assert-self-contained.sh
. "$(dirname "$0")/assert-self-contained.sh"
assert_self_contained "$OUT_PATH" "xara"
