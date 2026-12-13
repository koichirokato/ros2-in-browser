"""Split the environment into the base packages and the extra ones, for two erofs images.

GitHub Pages limits files to 100 MB, so the extra packages (EXTRA_SPECS in build.sh) go
into an image of their own. The guest mounts both and joins them with overlayfs at the
prefix, so they read as one environment.

Usage: python split.py PREFIX BASE_PACKAGES_FILE OUTDIR
Makes OUTDIR/base and OUTDIR/extra, hard links of PREFIX's files (copies where links
cannot be made). The files of packages not in BASE_PACKAGES_FILE, and their bytecode,
go to extra; every other file (those of no package included) goes to base.
"""

import glob
import json
import os
import shutil
import sys


def main(prefix: str, base_file: str, outdir: str) -> None:
    base = set(open(base_file).read().split())
    extra: set[str] = set()
    for meta in glob.glob(os.path.join(prefix, "conda-meta", "*.json")):
        d = json.load(open(meta))
        if d["name"] not in base:
            extra.update(d.get("files", []))

    def is_extra(rel: str) -> bool:
        if rel in extra:
            return True
        # Bytecode written by compileall: d/__pycache__/m.cpython-314.pyc belongs to d/m.py
        d, f = os.path.split(rel)
        if os.path.basename(d) == "__pycache__" and f.endswith(".pyc"):
            return os.path.join(os.path.dirname(d), f.split(".")[0] + ".py") in extra
        return False

    shutil.rmtree(outdir, ignore_errors=True)
    counts = {"base": 0, "extra": 0}
    for root, dirs, files in os.walk(prefix):
        for name in files + [d for d in dirs if os.path.islink(os.path.join(root, d))]:
            src = os.path.join(root, name)
            rel = os.path.relpath(src, prefix)
            part = "extra" if is_extra(rel) else "base"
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
    print(f"split: {counts['base']} files in base, {counts['extra']} in extra")


if __name__ == "__main__":
    if len(sys.argv) != 4:
        sys.exit("usage: split.py PREFIX BASE_PACKAGES_FILE OUTDIR")
    main(*sys.argv[1:])
