#!/usr/bin/env bash
# Build the Linux desktop binaries (AppImage + deb) inside WSL2 Ubuntu.
#
# This script is copied into a clean source tree by build-linux-wsl.ps1, so it
# never touches the Windows checkout or its node_modules. It expects Node to be
# unpacked in ~/.local/node (the wrapper installs it on first use).
set -euo pipefail

export PATH="$HOME/.local/node/bin:$PATH"
export CI=1

cd "$(dirname "$0")/.."

if ! command -v node >/dev/null 2>&1; then
  echo "node is missing: run scripts/build-linux-wsl.ps1 so it can provision ~/.local/node" >&2
  exit 1
fi

echo "== node $(node -v) / npm $(npm -v) =="
cd desktop
if [ "${SB_SKIP_INSTALL:-0}" = "1" ]; then
  echo "== install skipped (SB_SKIP_INSTALL=1) =="
  test -d node_modules || { echo "node_modules is missing" >&2; exit 1; }
elif [ ! -d node_modules ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  echo "== npm ci =="
  npm ci --no-audit --no-fund
else
  echo "== node_modules is current =="
fi

ARCH="${1:-x64}"
echo "== electron-builder: linux AppImage + deb + rpm + tar.gz ($ARCH) =="
npx electron-builder --linux AppImage deb rpm tar.gz "--$ARCH" --publish never

echo "== verify artifacts =="
APPIMAGE=$(ls -1 "../dist/SuperBox-"*"-linux-$ARCH.AppImage" 2>/dev/null | head -n1 || true)
DEB=$(ls -1 "../dist/SuperBox-"*"-linux-$ARCH.deb" 2>/dev/null | head -n1 || true)
RPM=$(ls -1 "../dist/SuperBox-"*"-linux-$ARCH.rpm" 2>/dev/null | head -n1 || true)
TAR=$(ls -1 "../dist/SuperBox-"*"-linux-$ARCH.tar.gz" 2>/dev/null | head -n1 || true)
if [ -z "$APPIMAGE" ] || [ -z "$DEB" ]; then
  echo "missing AppImage or deb in ../dist" >&2
  exit 1
fi

file "$APPIMAGE" "$DEB" ${RPM:+"$RPM"} ${TAR:+"$TAR"}
dpkg-deb --info "$DEB" | sed -n '1,20p'
dpkg-deb --contents "$DEB" | grep -E 'superbox$|\.desktop$|icon' | head -n 12

# AppImage: extract without FUSE (works in containers) and confirm the payload.
WORK=$(mktemp -d)
if [ "$ARCH" = "x64" ] || [ "$(uname -m)" = "aarch64" ]; then
  "$APPIMAGE" --appimage-extract >/dev/null
  test -x squashfs-root/superbox
  test -f squashfs-root/resources/app.asar
  test -f squashfs-root/resources/models/Xenova/all-MiniLM-L6-v2/onnx/model_quantized.onnx
  mv squashfs-root "$WORK/"
fi
rm -rf "$WORK"

sha256sum "$APPIMAGE" "$DEB" ${RPM:+"$RPM"} ${TAR:+"$TAR"}
echo "LINUX BUILD OK"
