#!/usr/bin/env python3
"""Write unkernel's distro header (KWDISTRO) into the first bytes of a ROS 2 image (ros.erofs, an add-on).

The header tells the SDK's HTTP disk what to fetch ahead (HttpBaseOptions):
  prefetch:   [0, start of the file data): the metadata, fetched when the page opens
  background: [prefetch, end of the hot files): the image's files in scripts/ros-hot.txt, fetched in
              the background once the guest first reads there (when the page sources setup.bash)
build.sh packs the image with -Eall-fragments, so all file data is one compressed stream (the
packed file) in the order mkfs.erofs visits the files, and puts the hot files first (.hot/).

erofs leaves its first 1024 bytes unused (the superblock starts at 1024), so the header fits there.

Usage: prefetch-header.py IMAGE SOURCE_DIR HOT_DIR DUMP_EROFS [NAME]
  SOURCE_DIR: the directory the image was built from; HOT_DIR: its .hot directory
  NAME: the image's name in the header (at most 31 bytes; default ros-jazzy)
"""
import os
import re
import struct
import subprocess
import sys

image, source, hot, dump = sys.argv[1:5]
name = (sys.argv[5] if len(sys.argv) > 5 else "ros-jazzy").encode()
if len(name) > 31:
    sys.exit(f"name too long: {name.decode()}")


def regular_size(path):
    return os.path.getsize(path) if os.path.isfile(path) and not os.path.islink(path) else 0


# Logical end of the hot files in the packed file: mkfs.erofs writes the files at the top of
# SOURCE_DIR first (they are small), then .hot/, which sorts before every other directory.
# Deduplication can only make the real end smaller.
end = sum(regular_size(os.path.join(source, f)) for f in os.listdir(source))
end += sum(regular_size(os.path.join(hot, f)) for f in os.listdir(hot))

stats = subprocess.run([dump, "-s", image], check=True, capture_output=True, text=True).stdout
packed = re.search(r"packed nid:\s+(\d+)", stats)
if not packed:
    sys.exit(f"{image}: no packed file (build it with -Eall-fragments)")
extents = subprocess.run([dump, "-e", f"--nid={packed[1]}", image], check=True, capture_output=True, text=True).stdout
# " 0:        0.. 1183132 | 1183132 :    1544192..   1806336 |  262144"
extents = [tuple(map(int, m)) for m in re.findall(r"(\d+)\.\.\s*(\d+) \|\s*\d+ :\s*(\d+)\.\.\s*(\d+)", extents)]
if not extents:
    sys.exit(f"{image}: cannot read the packed file's extents")
prefetch = min(e[2] for e in extents)
background = next((e[3] for e in extents if e[0] <= end < e[1]), max(e[3] for e in extents))

size = os.path.getsize(image)
with open(image, "r+b") as f:
    if any(f.read(136)):
        sys.exit(f"{image}: its first bytes are not free")
    header = b"KWDISTRO" + struct.pack("<IIQQ", 1, 136, size, prefetch)
    header += name.ljust(32, b"\0") + name.ljust(64, b"\0") + struct.pack("<Q", background)
    f.seek(0)
    f.write(header)
print(f"prefetch {prefetch / 1048576:.1f} MiB, background up to {background / 1048576:.1f} MiB of {size / 1048576:.1f} MiB")
