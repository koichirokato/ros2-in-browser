#!/bin/bash
# Build the page into dist/:
#   - copy the unkernel SDK and xterm.js from node_modules
#   - download the Debian image (debian.erofs) from unkernel's GitHub release
#   - install RoboStack's ROS 2 Jazzy (linux-aarch64) into $PREFIX and pack it as erofs (ros.erofs),
#     small enough for GitHub Pages' 100 MB file limit
# Requires: Node.js, Python 3, and mkfs.erofs 1.8 or later (erofs-utils); without it, erofs-utils is
# built from source, which needs git, autoconf, automake, libtool, pkg-config, liblzma-dev and uuid-dev
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=${WORK:-$HERE/.work}
PREFIX=${PREFIX:-/opt/rosenv}
SPECS=(${SPECS:-ros-jazzy-ros-core ros-jazzy-demo-nodes-cpp ros-jazzy-demo-nodes-py ros-jazzy-rmw-zenoh-cpp})
# Extra packages: of the non-ROS packages they pull in, only the shared libraries ROS 2 links are kept
# (scripts/prune.py). v4l2_camera publishes the browser's camera (/dev/video0); it pulls in OpenCV,
# and OpenCV pulls in Qt, OpenVINO, ffmpeg and more, of which it needs a few libraries.
EXTRA_SPECS=(${EXTRA_SPECS-ros-jazzy-v4l2-camera})
# lzma with a 256 KiB dictionary: unkernel's kernel cannot allocate the default one (up to 8 MiB),
# and mkfs.erofs only takes dictsize from version 1.8
COMPRESS=${COMPRESS:-lzma,level=109,dictsize=262144}
PCLUSTER=${PCLUSTER:-262144}
DIST=${DIST:-$HERE/dist}
cd "$HERE"
[ -d node_modules/unkernel ] || npm i --no-audit --no-fund
VERSION=$(node -p 'require("unkernel/package.json").version')

mkdir -p "$DIST/vendor/unkernel" "$DIST/vendor/xterm" "$DIST/guest"
cp index.html main.js viewer.js sw.js "$DIST/"
cp guest/show_image "$DIST/guest/"
# The SDK's browser files (cli and node are not needed)
cp -r node_modules/unkernel/dist/. "$DIST/vendor/unkernel/"
rm -f "$DIST"/vendor/unkernel/{cli,node}.* "$DIST"/vendor/unkernel/*.d.mts "$DIST"/vendor/unkernel/_chunks/*.d.mts
cp node_modules/@xterm/xterm/lib/xterm.js node_modules/@xterm/xterm/css/xterm.css \
   node_modules/@xterm/addon-fit/lib/addon-fit.js "$DIST/vendor/xterm/"

# The Debian image
if [ ! -f "$DIST/debian.erofs" ]; then
  curl -fL -o "$DIST/debian.erofs" "https://github.com/pithings/unkernel/releases/download/v$VERSION/debian.erofs"
fi

# The ROS 2 images. conda embeds its prefix in files, so the guest mounts them at the same $PREFIX:
# ros.erofs holds the base packages (SPECS), ros-extra.erofs the extra ones (EXTRA_SPECS), each under
# GitHub Pages' 100 MB file limit; the guest joins them with overlayfs
if [ ! -f "$PREFIX/setup.bash" ]; then
  [ -x "$WORK/venv/bin/python" ] || python3 -m venv "$WORK/venv"
  "$WORK/venv/bin/pip" install -q py-rattler
  "$WORK/venv/bin/python" "$HERE/scripts/mkenv.py" "$PREFIX" "${SPECS[@]}" "${EXTRA_SPECS[@]}"
  if [ ${#EXTRA_SPECS[@]} -gt 0 ]; then
    "$WORK/venv/bin/python" "$HERE/scripts/mkenv.py" - "${SPECS[@]}" > "$WORK/base-packages.txt"
    python3 "$HERE/scripts/prune.py" "$PREFIX" "$WORK/base-packages.txt"
  fi
fi
ROS_IMG=${ROS_IMG:-$WORK/ros.erofs}
EXTRA_IMG=${EXTRA_IMG:-$WORK/ros-extra.erofs}
if [ ! -f "$ROS_IMG" ]; then
  # Ship Python bytecode: the image is read-only, so without it every import compiles again.
  # The aarch64 python cannot run on the host, so compile with a host Python of the same version (3.14);
  # bytecode does not depend on the CPU. unchecked-hash .pyc files are used whatever the files' mtimes,
  # and -f also rewrites the timestamp-based ones conda installed (the image sets every mtime to 0).
  HOST_PREFIX=${HOST_PREFIX:-/opt/rosenv-host}
  [ -x "$HOST_PREFIX/bin/python3" ] || PLATFORM=linux-64 "$WORK/venv/bin/python" "$HERE/scripts/mkenv.py" "$HOST_PREFIX" python=3.14
  HOSTPY=$HOST_PREFIX/bin/python3
  "$HOSTPY" -m compileall -q -f -j0 --invalidation-mode unchecked-hash "$PREFIX/lib/python3.14" >/dev/null || true
  MKFS=mkfs.erofs
  if ! mkfs.erofs --help 2>&1 | grep -q dictsize; then
    MKFS=$WORK/erofs-utils/mkfs/mkfs.erofs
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
  mkimg() { "$MKFS" --quiet --all-root -z"$COMPRESS" -C"$PCLUSTER" -Efragments,dedupe -L "$1" -T0 "${EXCLUDE[@]}" "$2" "$3"; }
  rm -f "$EXTRA_IMG"
  if [ ${#EXTRA_SPECS[@]} -gt 0 ]; then
    [ -f "$WORK/base-packages.txt" ] || "$WORK/venv/bin/python" "$HERE/scripts/mkenv.py" - "${SPECS[@]}" > "$WORK/base-packages.txt"
    python3 "$HERE/scripts/split.py" "$PREFIX" "$WORK/base-packages.txt" "$WORK/split"
    mkimg rosenv "$ROS_IMG" "$WORK/split/base"
    mkimg rosextra "$EXTRA_IMG" "$WORK/split/extra"
    rm -rf "$WORK/split"
  else
    mkimg rosenv "$ROS_IMG" "$PREFIX"
  fi
fi
rm -f "$DIST"/ros.erofs.[0-9]* "$DIST/parts.json" "$DIST/ros-extra.erofs"   # left by older builds
for pair in "$ROS_IMG:ros.erofs" "$EXTRA_IMG:ros-extra.erofs"; do
  img=${pair%:*} name=${pair##*:}
  [ -f "$img" ] || continue
  cp "$img" "$DIST/$name"
  [ "$(stat -c %s "$img")" -le $((100 * 1024 * 1024)) ] || echo "warning: $name is over GitHub Pages' 100 MiB file limit" >&2
done
ls -la "$DIST" | awk 'NR>1 {print $5, $9}'
