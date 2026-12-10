#!/bin/bash
# Build the page into dist/:
#   - copy the unkernel SDK and xterm.js from node_modules
#   - download the Debian image (debian.erofs) from unkernel's GitHub release
#   - install RoboStack's ROS 2 Jazzy (linux-aarch64) into $PREFIX and pack it as erofs (ros.erofs)
#   - split ros.erofs into 64 MiB parts for GitHub Pages' 100 MB file limit (sw.js joins them)
# Requires: Node.js, Python 3, mkfs.erofs (erofs-utils)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=${WORK:-$HERE/.work}
PREFIX=${PREFIX:-/opt/rosenv}
SPECS=(${SPECS:-ros-jazzy-ros-core ros-jazzy-demo-nodes-cpp ros-jazzy-demo-nodes-py ros-jazzy-rmw-zenoh-cpp})
# unkernel's kernel cannot mount lzma-compressed erofs (Cannot allocate memory), so use lz4hc
COMPRESS=${COMPRESS:-lz4hc,12}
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
if [ ! -f "$DIST/debian.erofs" ]; then
  curl -fL -o "$DIST/debian.erofs" "https://github.com/pithings/unkernel/releases/download/v$VERSION/debian.erofs"
fi

# The ROS 2 image. conda embeds its prefix in files, so the guest mounts it at the same $PREFIX
if [ ! -f "$PREFIX/setup.bash" ]; then
  [ -x "$WORK/venv/bin/python" ] || python3 -m venv "$WORK/venv"
  "$WORK/venv/bin/pip" install -q py-rattler
  "$WORK/venv/bin/python" "$HERE/scripts/mkenv.py" "$PREFIX" "${SPECS[@]}"
fi
ROS_IMG=${ROS_IMG:-$WORK/ros.erofs}
if [ ! -f "$ROS_IMG" ]; then
  # Ship Python bytecode: the image is read-only, so without it every import compiles again.
  # The aarch64 python cannot run on the host, so compile with a host Python of the same version (3.14);
  # bytecode does not depend on the CPU. unchecked-hash .pyc files are used whatever the files' mtimes,
  # and -f also rewrites the timestamp-based ones conda installed (the image sets every mtime to 0).
  HOST_PREFIX=${HOST_PREFIX:-/opt/rosenv-host}
  [ -x "$HOST_PREFIX/bin/python3" ] || PLATFORM=linux-64 "$WORK/venv/bin/python" "$HERE/scripts/mkenv.py" "$HOST_PREFIX" python=3.14
  HOSTPY=$HOST_PREFIX/bin/python3
  "$HOSTPY" -m compileall -q -f -j0 --invalidation-mode unchecked-hash "$PREFIX/lib/python3.14" >/dev/null || true
  # Leave out headers and conda metadata, which are not needed at run time
  mkfs.erofs --quiet --all-root -z"$COMPRESS" -C65536 -Efragments,dedupe -L rosenv -T0 \
    --exclude-regex='^(include|conda-meta|share/doc|share/man)(/|$)' "$ROS_IMG" "$PREFIX"
fi
# Split it, and list the parts in parts.json
PART=$((64 * 1024 * 1024))
rm -f "$DIST"/ros.erofs "$DIST"/ros.erofs.[0-9]*
split -b $PART -d -a 3 "$ROS_IMG" "$DIST/ros.erofs."
SIZE=$(stat -c %s "$ROS_IMG")
printf '{"ros.erofs": {"size": %d, "partSize": %d, "count": %d}}\n' "$SIZE" "$PART" $(( (SIZE + PART - 1) / PART )) > "$DIST/parts.json"
ls -la "$DIST" | awk 'NR>1 {print $5, $9}'
