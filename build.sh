#!/bin/bash
# Build the page into dist/:
#   - copy the unkernel SDK and xterm.js from node_modules
#   - download the Debian image (debian.erofs) from unkernel's GitHub release
#   - install RoboStack's ROS 2 Jazzy (linux-aarch64) into $PREFIX and pack it as erofs (ros.erofs),
#     small enough for GitHub Pages' 100 MB file limit, with the files `ros2 run` reads first
#   - pack each add-on (scripts/addons.txt) as an image of its own (addon-NAME.erofs), which the page
#     mounts over ros.erofs when the URL asks for it (?addons=NAME,...)
#   - name the images by their content (ros.<hash>.erofs), so browsers can keep them for good
# Requires: Node.js, Python 3, readelf (binutils), and mkfs.erofs 1.8 or later (erofs-utils); without it, erofs-utils is
# built from source, which needs git, autoconf, automake, libtool, pkg-config, liblzma-dev and uuid-dev
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=${WORK:-$HERE/.work}
PREFIX=${PREFIX:-/opt/rosenv}
SPECS=(${SPECS:-ros-jazzy-ros-core ros-jazzy-demo-nodes-cpp ros-jazzy-demo-nodes-py ros-jazzy-rmw-zenoh-cpp})
ADDONS_FILE=${ADDONS_FILE:-$HERE/scripts/addons.txt}
# lzma with a 256 KiB dictionary: unkernel's kernel cannot allocate the default one (up to 8 MiB),
# and mkfs.erofs only takes dictsize from version 1.8
COMPRESS=${COMPRESS:-lzma,level=109,dictsize=262144}
PCLUSTER=${PCLUSTER:-262144}
DIST=${DIST:-$HERE/dist}
cd "$HERE"
[ -d node_modules/unkernel ] && [ -d node_modules/three ] || npm i --no-audit --no-fund
VERSION=$(node -p 'require("unkernel/package.json").version')

mkdir -p "$DIST/vendor/unkernel" "$DIST/vendor/xterm" "$DIST/vendor/three" "$DIST/guest"
cp index.html main.js addons.js viewer.js panels.js bridge.js topics.js gamepad.js sim.js plot.js view3d.js sw.js "$DIST/"
cp guest/show_image guest/browser_bridge "$DIST/guest/"
# The SDK's browser files (cli and node are not needed)
cp -r node_modules/unkernel/dist/. "$DIST/vendor/unkernel/"
rm -f "$DIST"/vendor/unkernel/{cli,node}.* "$DIST"/vendor/unkernel/*.d.mts "$DIST"/vendor/unkernel/_chunks/*.d.mts
cp node_modules/@xterm/xterm/lib/xterm.js node_modules/@xterm/xterm/css/xterm.css \
   node_modules/@xterm/addon-fit/lib/addon-fit.js "$DIST/vendor/xterm/"
# three.js, for the 3D panel (view3d.js), which loads it when it first opens
cp node_modules/three/build/three.module.js node_modules/three/build/three.core.js node_modules/three/LICENSE "$DIST/vendor/three/"

# The Debian image
DEB_IMG=$WORK/debian-$VERSION.erofs
if [ ! -f "$DEB_IMG" ]; then
  mkdir -p "$WORK"
  curl -fL -o "$DEB_IMG.tmp" "https://github.com/pithings/unkernel/releases/download/v$VERSION/debian.erofs"
  mv "$DEB_IMG.tmp" "$DEB_IMG"
fi

# The ROS 2 images. conda embeds its prefix in files, so the guest mounts them at the same $PREFIX.
# The base specs and every add-on's are solved and installed together, so all images share one set
# of versions; scripts/split.py then sorts the files into ros.erofs and one image per add-on.
ADDONS=() ADDON_SPECS=()
while read -ra words || [ ${#words[@]} -gt 0 ]; do
  [ ${#words[@]} -gt 0 ] || continue
  ADDONS+=("${words[0]}")
  ADDON_SPECS+=("${words[@]:1}")
done < <(sed -e 's/#.*//' "$ADDONS_FILE")
# What the environment is installed from: a change installs it again (rattler also removes the
# packages no longer needed)
ENV_STAMP=$( (printf '%s\n' "$PREFIX" "${SPECS[@]}"; sed -e 's/#.*//' -e '/^[[:space:]]*$/d' "$ADDONS_FILE") | sha256sum | cut -c1-16)
if [ ! -f "$PREFIX/setup.bash" ] || [ "$(cat "$WORK/env-stamp" 2>/dev/null)" != "$ENV_STAMP" ]; then
  [ -x "$WORK/venv/bin/python" ] || python3 -m venv "$WORK/venv"
  "$WORK/venv/bin/pip" install -q py-rattler
  "$WORK/venv/bin/python" "$HERE/scripts/mkenv.py" "$PREFIX" "${SPECS[@]}" "${ADDON_SPECS[@]}"
  mkdir -p "$WORK"
  echo "$ENV_STAMP" > "$WORK/env-stamp"
fi
# What the images are built from: a change builds them again
IMG_STAMP=$( (echo "$ENV_STAMP $COMPRESS $PCLUSTER"; cat "$HERE"/scripts/{split.py,prefetch-header.py,ros-exclude.txt,ros-hot.txt}) | sha256sum | cut -c1-16)
IMG_DIR=$WORK/images-$IMG_STAMP
NAMES=(ros "${ADDONS[@]/#/addon-}")
need_build=false
for n in "${NAMES[@]}"; do
  # (an image from an older build.sh has no prefetch header at its start: build it again)
  if [ ! -f "$IMG_DIR/$n.erofs" ] || [ "$(head -c 8 "$IMG_DIR/$n.erofs")" != KWDISTRO ]; then need_build=true; fi
done
if $need_build; then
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
  # base/ and one directory per add-on: hard links to $PREFIX's files
  SPLIT=$WORK/split
  trap 'rm -rf "$SPLIT"' EXIT
  python3 "$HERE/scripts/split.py" "$PREFIX" "$SPLIT" "${SPECS[*]}" "$ADDONS_FILE"
  rm -rf "$WORK"/images-* "$WORK/ros.erofs"   # (and an older build.sh's image)
  mkdir -p "$IMG_DIR"
  for n in "${NAMES[@]}"; do
    if [ "$n" = ros ]; then src=$SPLIT/base label=rosenv hdr=ros-jazzy; else src=$SPLIT/${n#addon-} label=${n:0:15} hdr=$n; fi
    # Put the files `ros2 run` reads (scripts/ros-hot.txt) first: mkfs.erofs writes a file's data where
    # it first meets the file, and .hot/ (hard links to them) sorts before every other directory.
    # With all-fragments all file data is one compressed stream in that order, so the hot files are
    # one range near the start of the image, which the page fetches in the background (prefetch-header.py).
    # Each image gets the hot files it holds.
    HOT=$src/.hot
    mkdir "$HOT"
    i=0
    while read -r f; do
      if [ -f "$src/$f" ] && [ ! -L "$src/$f" ]; then i=$((i + 1)); ln "$src/$f" "$HOT/$(printf %05d $i)"; fi
    done < <(grep -v -e '^#' -e '^$' "$HERE/scripts/ros-hot.txt")
    # A fixed UUID (from the image's name; mkfs.erofs makes a random one): with -T0 the same files
    # make the same image, so its hashed name, and what browsers keep of it, survive a rebuild
    uuid=$(printf %s "$n" | md5sum | sed -E 's/^(.{8})(.{4})(.{4})(.{4})(.{12}).*/\1-\2-\3-\4-\5/')
    "$MKFS" --quiet --all-root -z"$COMPRESS" -C"$PCLUSTER" -Eall-fragments,dedupe -L "$label" -U "$uuid" -T0 "${EXCLUDE[@]}" "$IMG_DIR/$n.erofs.tmp" "$src"
    python3 "$HERE/scripts/prefetch-header.py" "$IMG_DIR/$n.erofs.tmp" "$src" "$HOT" "$DUMP" "$hdr"
    mv "$IMG_DIR/$n.erofs.tmp" "$IMG_DIR/$n.erofs"
  done
  rm -rf "$SPLIT"
fi
# Name the images by their content: the service worker keeps what it fetched of them for good
rm -f "$DIST"/*.erofs "$DIST"/ros.erofs.[0-9]* "$DIST/parts.json"   # older builds' images
DEB_NAME=debian.$(sha256sum "$DEB_IMG" | cut -c1-16).erofs
cp "$DEB_IMG" "$DIST/$DEB_NAME"
sed -i "s|\"debian\.erofs\"|\"$DEB_NAME\"|" "$DIST/main.js"
ADDON_MAP=
for n in "${NAMES[@]}"; do
  img=$IMG_DIR/$n.erofs
  name=$n.$(sha256sum "$img" | cut -c1-16).erofs
  cp "$img" "$DIST/$name"
  if [ "$n" = ros ]; then sed -i "s|\"ros\.erofs\"|\"$name\"|" "$DIST/main.js"; else ADDON_MAP+="${ADDON_MAP:+, }\"${n#addon-}\": \"$name\""; fi
  [ "$(stat -c %s "$img")" -le $((100 * 1024 * 1024)) ] || echo "warning: $n.erofs is over GitHub Pages' 100 MiB file limit" >&2
done
# main.js's table of the add-ons: name -> image
sed -i "s|^const ADDONS = {};.*|const ADDONS = { $ADDON_MAP };|" "$DIST/main.js"
ls -la "$DIST" | awk 'NR>1 {print $5, $9}'
