#!/bin/bash
# ブラウザで ROS 2 を動かすページを dist/ に組み立てる。
#   - unkernel の SDK と xterm.js を node_modules からコピーする
#   - Debian のイメージ（debian.erofs）を unkernel の GitHub Release から取得する
#   - RoboStack の ROS 2 Jazzy（linux-aarch64）を $PREFIX に展開し、erofs のイメージ（ros.erofs）にする
#   - GitHub Pages の 1 ファイル 100 MB の制限に合わせ、ros.erofs を 64 MiB ごとに分割する（sw.js が組み立てる）
# 必要なもの: Node.js、Python 3、mkfs.erofs（erofs-utils）
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=${WORK:-$HERE/.work}
PREFIX=${PREFIX:-/opt/rosenv}
SPECS=(${SPECS:-ros-jazzy-ros-core ros-jazzy-demo-nodes-cpp ros-jazzy-demo-nodes-py ros-jazzy-rmw-zenoh-cpp})
# unkernel のカーネルは lzma の erofs をマウントできない（Cannot allocate memory）。lz4hc を使う
COMPRESS=${COMPRESS:-lz4hc,12}
DIST=${DIST:-$HERE/dist}
cd "$HERE"
[ -d node_modules/unkernel ] || npm i --no-audit --no-fund
VERSION=$(node -p 'require("unkernel/package.json").version')

mkdir -p "$DIST/vendor/unkernel" "$DIST/vendor/xterm"
cp index.html main.js sw.js "$DIST/"
# SDK のブラウザ向けのファイル（cli と node は不要）
cp -r node_modules/unkernel/dist/. "$DIST/vendor/unkernel/"
rm -f "$DIST"/vendor/unkernel/{cli,node}.* "$DIST"/vendor/unkernel/*.d.mts "$DIST"/vendor/unkernel/_chunks/*.d.mts
cp node_modules/@xterm/xterm/lib/xterm.js node_modules/@xterm/xterm/css/xterm.css \
   node_modules/@xterm/addon-fit/lib/addon-fit.js "$DIST/vendor/xterm/"

# Debian のイメージ
if [ ! -f "$DIST/debian.erofs" ]; then
  curl -fL -o "$DIST/debian.erofs" "https://github.com/pithings/unkernel/releases/download/v$VERSION/debian.erofs"
fi

# ROS 2 のイメージ。conda はパスを埋め込むため、ゲストでも $PREFIX にマウントする
if [ ! -f "$PREFIX/setup.bash" ]; then
  [ -x "$WORK/venv/bin/python" ] || python3 -m venv "$WORK/venv"
  "$WORK/venv/bin/pip" install -q py-rattler
  "$WORK/venv/bin/python" "$HERE/scripts/mkenv.py" "$PREFIX" "${SPECS[@]}"
fi
ROS_IMG=${ROS_IMG:-$WORK/ros.erofs}
if [ ! -f "$ROS_IMG" ]; then
  # Python のバイトコードを入れておく。イメージは読み取り専用なので、無いと import のたびにコンパイルし直す。
  # aarch64 の python はホストで動かないため、同じ版（3.14）のホストの Python でコンパイルする（バイトコードは CPU に依存しない）。
  # unchecked-hash にすると、ファイルの更新時刻に関係なく使われる（conda が入れた時刻方式のものも -f で作り直す）
  HOST_PREFIX=${HOST_PREFIX:-/opt/rosenv-host}
  [ -x "$HOST_PREFIX/bin/python3" ] || PLATFORM=linux-64 "$WORK/venv/bin/python" "$HERE/scripts/mkenv.py" "$HOST_PREFIX" python=3.14
  HOSTPY=$HOST_PREFIX/bin/python3
  "$HOSTPY" -m compileall -q -f -j0 --invalidation-mode unchecked-hash "$PREFIX/lib/python3.14" >/dev/null || true
  # 実行時に使わないヘッダーと conda のメタデータは入れない
  mkfs.erofs --quiet --all-root -z"$COMPRESS" -C65536 -Efragments,dedupe -L rosenv -T0 \
    --exclude-regex='^(include|conda-meta|share/doc|share/man)(/|$)' "$ROS_IMG" "$PREFIX"
fi
# 分割と、その一覧（parts.json）
PART=$((64 * 1024 * 1024))
rm -f "$DIST"/ros.erofs "$DIST"/ros.erofs.[0-9]*
split -b $PART -d -a 3 "$ROS_IMG" "$DIST/ros.erofs."
SIZE=$(stat -c %s "$ROS_IMG")
printf '{"ros.erofs": {"size": %d, "partSize": %d, "count": %d}}\n' "$SIZE" "$PART" $(( (SIZE + PART - 1) / PART )) > "$DIST/parts.json"
ls -la "$DIST" | awk 'NR>1 {print $5, $9}'
