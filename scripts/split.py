#!/usr/bin/env python3
"""Split the installed environment into the base image's files and each add-on's.

build.sh installs the base specs and every add-on's specs into PREFIX in one solve, so all the
images share one set of versions. This script sorts PREFIX's files by package, following the
dependencies the packages record in conda-meta/:
  base:   the packages the base specs need, and the files of no package (setup.bash, .pyc of
          base files, ...)
  NAME:   the packages add-on NAME's specs need that base does not. A package two add-ons need
          goes into both: each image then works without the other, and the guest's overlayfs
          shows one copy (the copies are the same files).
Of an add-on's other packages (not ROS packages, ros-* and ros2-*, not pure Python packages,
whose files hold no ELF, and not the packages its specs name), only the shared libraries the kept files need (DT_NEEDED, followed
recursively) are kept: a package such as OpenCV pulls in Qt, ffmpeg and more that the nodes never
load. Python modules with compiled parts (cv2, numpy, ...) are left out with the rest, unless the
base already has them. PREFIX itself is not changed.

Usage: split.py PREFIX OUTDIR BASE_SPECS ADDONS_FILE
  BASE_SPECS: the base specs, separated by spaces
  ADDONS_FILE: lines "NAME SPEC [SPEC ...]" (scripts/addons.txt)
Makes OUTDIR/base and OUTDIR/NAME for each add-on: hard links to PREFIX's files (copies where links
cannot be made). Requires readelf (binutils).
"""
import glob
import json
import os
import re
import shutil
import subprocess
import sys


def spec_name(spec: str) -> str:
    # "python=3.14", "foo >=1.2", "conda-forge::bar" -> the package name
    return re.split(r"[\s=<>!~\[]", spec.split("::")[-1], maxsplit=1)[0].lower()


def read_addons(path: str) -> dict[str, list[str]]:
    addons = {}
    for line in open(path):
        words = line.split("#", 1)[0].split()
        if not words:
            continue
        name, specs = words[0], words[1:]
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,23}", name) or name == "base" or name in addons or not specs:
            sys.exit(f"{path}: bad line: {line.strip()}")
        addons[name] = specs
    return addons


def is_elf(path: str) -> bool:
    try:
        with open(path, "rb") as f:
            return f.read(4) == b"\x7fELF"
    except OSError:
        return False


def needed(path: str) -> list[str]:
    out = subprocess.run(["readelf", "-d", path], capture_output=True, text=True).stdout
    return re.findall(r"\(NEEDED\).*\[(.+?)\]", out)


def main(prefix: str, outdir: str, base_specs: str, addons_file: str) -> None:
    files: dict[str, list[str]] = {}
    depends: dict[str, list[str]] = {}
    for meta in glob.glob(os.path.join(prefix, "conda-meta", "*.json")):
        d = json.load(open(meta))
        files[d["name"]] = d.get("files", [])
        depends[d["name"]] = [dep.split()[0] for dep in d.get("depends", [])]

    def closure(specs: list[str]) -> set[str]:
        seen: set[str] = set()
        stack = [spec_name(s) for s in specs]
        while stack:
            n = stack.pop()
            if n in seen or n not in files:   # virtual packages (__glibc) are not installed
                continue
            seen.add(n)
            stack += depends[n]
        return seen

    def pure_python(n: str) -> bool:
        return (any("/site-packages/" in f for f in files[n])
                and not any(is_elf(os.path.join(prefix, f)) for f in files[n] if not os.path.islink(os.path.join(prefix, f))))

    base = closure(base_specs.split())
    parts = {"base": base}
    named = {"base": set()}   # the packages an add-on's specs name: kept whole
    for name, specs in read_addons(addons_file).items():
        parts[name] = closure(specs) - base
        named[name] = {spec_name(s) for s in specs}
    if missing := set(files) - set().union(*parts.values()):
        sys.exit(f"split: installed but needed by no spec: {' '.join(sorted(missing))}")

    # The files of each part (paths relative to PREFIX)
    real_prefix = os.path.realpath(prefix)
    part_files: dict[str, set[str]] = {}
    for part, pkgs in parts.items():
        keep = set()
        pruned = []
        for n in pkgs:
            if part == "base" or n in named[part] or n.startswith(("ros-", "ros2-")) or pure_python(n):
                keep.update(files[n])
            else:
                pruned.append(n)
        if py := sorted(n for n in pruned if any("/site-packages/" in f for f in files[n])):
            print(f"split: {part}: left out the Python modules of {' '.join(py)} (they have compiled parts)")
        # The shared libraries the kept ELF files need, from the pruned packages' lib/
        lib = {}
        for n in pruned:
            for f in files[n]:
                if f.startswith("lib/") and f.count("/") == 1:
                    lib[f[4:]] = f
        stack = [] if not pruned else [f for f in keep if os.path.isfile(os.path.join(prefix, f)) and not os.path.islink(os.path.join(prefix, f))
                 and is_elf(os.path.join(prefix, f))]
        while stack:
            for so in needed(os.path.join(prefix, stack.pop())):
                f = lib.pop(so, None)
                while f is not None and f not in keep:
                    # a link such as libfoo.so.1 -> libfoo.so.1.2: keep the link and what it points to
                    keep.add(f)
                    p = os.path.join(prefix, f)
                    if os.path.islink(p):
                        f = os.path.relpath(os.path.realpath(p), real_prefix)
                        lib.pop(os.path.basename(f), None)
                    else:
                        if is_elf(p):
                            stack.append(f)
                        f = None
        part_files[part] = keep

    owned = set().union(*(set(files[n]) for n in files))
    shutil.rmtree(outdir, ignore_errors=True)
    counts = dict.fromkeys(parts, 0)
    for root, dirs, names in os.walk(prefix):
        if root == prefix:
            dirs[:] = [d for d in dirs if d != ".hot"]   # build.sh's links, made again for each image
        if root != prefix and not dirs and not names:
            os.makedirs(os.path.join(outdir, "base", os.path.relpath(root, prefix)), exist_ok=True)   # an empty directory
        for name in names + [d for d in dirs if os.path.islink(os.path.join(root, d))]:
            src = os.path.join(root, name)
            rel = os.path.relpath(src, prefix)
            owner = rel
            # Bytecode written by compileall: d/__pycache__/m.cpython-314.pyc goes with d/m.py
            d, f = os.path.split(rel)
            if os.path.basename(d) == "__pycache__" and f.endswith(".pyc"):
                owner = os.path.join(os.path.dirname(d), f.split(".")[0] + ".py")
                if not os.path.exists(os.path.join(prefix, owner)):
                    continue   # left by a package since removed
            if owner in owned:
                targets = [p for p, fs in part_files.items() if owner in fs]
            else:
                targets = ["base"]   # files of no package
            for part in targets:
                dst = os.path.join(outdir, part, rel)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                if os.path.islink(src):
                    os.symlink(os.readlink(src), dst)
                else:
                    try:
                        os.link(src, dst)
                    except OSError:
                        shutil.copy2(src, dst)
                counts[part] += 1
    print("split:", ", ".join(f"{p} {n} files" for p, n in counts.items()))
    if empty := [p for p, n in counts.items() if not n]:
        sys.exit(f"split: nothing to put in {', '.join(empty)} (the base specs have it all)")


if __name__ == "__main__":
    if len(sys.argv) != 5:
        sys.exit("usage: split.py PREFIX OUTDIR BASE_SPECS ADDONS_FILE")
    main(*sys.argv[1:])
