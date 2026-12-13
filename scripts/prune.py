"""Remove the parts of extra packages that ROS 2 does not load.

A package such as ros-jazzy-v4l2-camera pulls in OpenCV, and OpenCV pulls in Qt, OpenVINO,
ffmpeg and more (about 1 GB), while the node only links a few OpenCV libraries.

Usage: python prune.py PREFIX BASE_PACKAGES_FILE
BASE_PACKAGES_FILE lists the names of the packages the base specs solve to, one per line.
Packages in it, and ROS packages (ros-*, ros2-*), are kept whole. Of the other packages,
only the shared libraries in lib/ that the kept ELF files need (DT_NEEDED, followed
recursively) are kept; their other files are removed.
Requires readelf (binutils).
"""

import glob
import json
import os
import re
import subprocess
import sys


def is_elf(path: str) -> bool:
    try:
        with open(path, "rb") as f:
            return f.read(4) == b"\x7fELF"
    except OSError:
        return False


def needed(path: str) -> list[str]:
    out = subprocess.run(["readelf", "-d", path], capture_output=True, text=True).stdout
    return re.findall(r"\(NEEDED\).*\[(.+?)\]", out)


def main(prefix: str, base_file: str) -> None:
    base = set(open(base_file).read().split())
    keep_whole, extra = [], []
    for meta in glob.glob(os.path.join(prefix, "conda-meta", "*.json")):
        d = json.load(open(meta))
        name, files = d["name"], d.get("files", [])
        if name in base or name.startswith(("ros-", "ros2-")):
            keep_whole += files
        else:
            extra.append((name, files))

    # The shared libraries the kept ELF files need, by name, in lib/
    lib = os.path.join(prefix, "lib")
    seen: set[str] = set()
    stack = [os.path.join(prefix, f) for f in keep_whole]
    stack = [p for p in stack if os.path.isfile(p) and not os.path.islink(p) and is_elf(p)]
    while stack:
        for n in needed(stack.pop()):
            p = os.path.join(lib, n)
            if n not in seen and os.path.exists(p):
                seen.add(n)
                stack.append(os.path.realpath(p))
    # Keep the needed names and what their symlinks point to
    keep = set()
    for n in seen:
        p = os.path.join(lib, n)
        keep.add(os.path.relpath(p, prefix))
        keep.add(os.path.relpath(os.path.realpath(p), prefix))

    removed = 0
    for name, files in extra:
        for f in files:
            if f in keep:
                continue
            p = os.path.join(prefix, f)
            if os.path.lexists(p):
                removed += os.lstat(p).st_size
                os.remove(p)
    print(f"pruned {len(extra)} extra packages: removed {removed / 1e6:.0f} MB")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: prune.py PREFIX BASE_PACKAGES_FILE")
    main(sys.argv[1], sys.argv[2])
