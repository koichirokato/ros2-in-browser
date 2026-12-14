#!/bin/bash
# Build the page into dist/:
#   - copy the unkernel SDK and xterm.js from node_modules
#   - download the Debian image (debian.erofs) from unkernel's GitHub release
#   - install RoboStack's ROS 2 Jazzy (linux-aarch64) into $PREFIX and pack it as erofs (ros.erofs),
#     small enough for GitHub Pages' 100 MB file limit, with the files `ros2 run` reads first
#   - name the images by their content (ros.<hash>.erofs), so browsers can keep them for good
# Requires: Node.js, Python 3, and mkfs.erofs 1.8 or later (erofs-utils); without it, erofs-utils is
# built from source, which needs git, autoconf, automake, libtool, pkg-config, liblzma-dev and uuid-dev
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=${WORK:-$HERE/.work}
PREFIX=${PREFIX:-/opt/rosenv}
SPECS=(${SPECS:-ros-jazzy-ros-core ros-jazzy-demo-nodes-cpp ros-jazzy-demo-nodes-py ros-jazzy-rmw-zenoh-cpp})
# lzma with a 256 KiB dictionary: unkernel's kernel cannot allocate the default one (up to 8 MiB),
# and mkfs.erofs only takes dictsize from version 1.8
COMPRESS=${COMPRESS:-lzma,level=109,dictsize=262144}
PCLUSTER=${PCLUSTER:-262144}
DIST=${DIST:-$HERE/dist}
cd "$HERE"
[ -d node_modules/unkernel ] || npm i --no-audit --no-fund
VERSION=$(node -p 'require("unkernel/package.json").version')

mkdir -p "$DIST/vendor/unkernel" "$DIST/vendor/xterm"
cp index.html main.js sw.js "$DIST/"
# The SDK's browser files (cli and node are not needed)
cp -r node_modules/unkernel/dist/. "$DIST/vendor/unkernel/"
rm -f "$DIST"/vendor/unkernel/{cli,node}.* "$DIST"/vendor/unkernel/*.d.mts "$DIST"/vendor/unkernel/_chunks/*.d.mts
cp node_modules/@xterm/xterm/lib/xterm.js node_modules/@xterm/xterm/css/xterm.css \
   node_modules/@xterm/addon-fit/lib/addon-fit.js "$DIST/vendor/xterm/"

# The Debian image
DEB_IMG=$WORK/debian-$VERSION.erofs
if [ ! -f "$DEB_IMG" ]; then
  mkdir -p "$WORK"
  curl -fL -o "$DEB_IMG.tmp" "https://github.com/pithings/unkernel/releases/download/v$VERSION/debian.erofs"
  mv "$DEB_IMG.tmp" "$DEB_IMG"
fi

# The ROS 2 image. conda embeds its prefix in files, so the guest mounts it at the same $PREFIX
if [ ! -f "$PREFIX/setup.bash" ]; then
  [ -x "$WORK/venv/bin/python" ] || python3 -m venv "$WORK/venv"
  "$WORK/venv/bin/pip" install -q py-rattler
  "$WORK/venv/bin/python" "$HERE/scripts/mkenv.py" "$PREFIX" "${SPECS[@]}"
fi
ROS_IMG=${ROS_IMG:-$WORK/ros.erofs}
# (an image from an older build.sh has no prefetch header at its start: build it again)
if [ ! -f "$ROS_IMG" ] || [ "$(head -c 8 "$ROS_IMG")" != KWDISTRO ]; then
  # Ship Python bytecode: the image is read-only, so without it every import compiles again.
  # The aarch64 python cannot run on the host, so compile with a host Python of the same version (3.14);
  # bytecode does not depend on the CPU. unchecked-hash .pyc files are used whatever the files' mtimes,
  # and -f also rewrites the timestamp-based ones conda installed (the image sets every mtime to 0).
  HOST_PREFIX=${HOST_PREFIX:-/opt/rosenv-host}
  [ -x "$HOST_PREFIX/bin/python3" ] || PLATFORM=linux-64 "$WORK/venv/bin/python" "$HERE/scripts/mkenv.py" "$HOST_PREFIX" python=3.14
  HOSTPY=$HOST_PREFIX/bin/python3
  "$HOSTPY" -m compileall -q -f -j0 --invalidation-mode unchecked-hash "$PREFIX/lib/python3.14" >/dev/null || true
  MKFS=mkfs.erofs DUMP=dump.erofs
  if ! mkfs.erofs --help 2>&1 | grep -q dictsize; then
    MKFS=$WORK/erofs-utils/mkfs/mkfs.erofs DUMP=$WORK/erofs-utils/dump/dump.erofs
    if [ ! -x "$MKFS" ]; then
      rm -rf "$WORK/erofs-utils"
      git clone -q --depth 1 -b v1.8.10 https://git.kernel.org/pub/scm/linux/kernel/git/xiang/erofs-utils.git "$WORK/erofs-utils"
      (cd "$WORK/erofs-utils" && ./autogen.sh >/dev/null 2>&1 && ./configure -q --enable-lzma --disable-lz4 --disable-fuse \
        --without-libdeflate --without-libzstd --without-qpl --without-xxhash && make -s -j"$(nproc)") >/dev/null
    fi
  fi
  # Leave out files that are not needed at run time (scripts/ros-exclude.txt)
  EXCLUDE=()
  while read -r re; do EXCLUDE+=(--exclude-regex="$re"); done < <(grep -v -e '^#' -e '^$' "$HERE/scripts/ros-exclude.txt")
  # Put the files `ros2 run` reads (scripts/ros-hot.txt) first: mkfs.erofs writes a file's data where
  # it first meets the file, and .hot/ (hard links to them) sorts before every other directory.
  # With all-fragments all file data is one compressed stream in that order, so the hot files are
  # one range near the start of the image, which the page fetches in the background (prefetch-header.py).
  HOT=$PREFIX/.hot
  rm -rf "$HOT"
  mkdir "$HOT"
  trap 'rm -rf "$HOT"' EXIT
  n=0
  while read -r f; do
    if [ -f "$PREFIX/$f" ] && [ ! -L "$PREFIX/$f" ]; then n=$((n + 1)); ln "$PREFIX/$f" "$HOT/$(printf %05d $n)"; fi
  done < <(grep -v -e '^#' -e '^$' "$HERE/scripts/ros-hot.txt")
  "$MKFS" --quiet --all-root -z"$COMPRESS" -C"$PCLUSTER" -Eall-fragments,dedupe -L rosenv -T0 "${EXCLUDE[@]}" "$ROS_IMG.tmp" "$PREFIX"
  python3 "$HERE/scripts/prefetch-header.py" "$ROS_IMG.tmp" "$PREFIX" "$HOT" "$DUMP"
  rm -rf "$HOT"
  mv "$ROS_IMG.tmp" "$ROS_IMG"
fi
# Name the images by their content: the service worker keeps what it fetched of them for good
rm -f "$DIST"/*.erofs "$DIST"/ros.erofs.[0-9]* "$DIST/parts.json"   # older builds' images
DEB_NAME=debian.$(sha256sum "$DEB_IMG" | cut -c1-16).erofs
ROS_NAME=ros.$(sha256sum "$ROS_IMG" | cut -c1-16).erofs
cp "$DEB_IMG" "$DIST/$DEB_NAME"
cp "$ROS_IMG" "$DIST/$ROS_NAME"
sed -i -e "s|\"debian\.erofs\"|\"$DEB_NAME\"|" -e "s|\"ros\.erofs\"|\"$ROS_NAME\"|" "$DIST/main.js"
[ "$(stat -c %s "$ROS_IMG")" -le $((100 * 1024 * 1024)) ] || echo "warning: ros.erofs is over GitHub Pages' 100 MiB file limit" >&2
ls -la "$DIST" | awk 'NR>1 {print $5, $9}'
