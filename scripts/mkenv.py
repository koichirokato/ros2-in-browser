"""Install RoboStack's ROS 2 Jazzy for linux-aarch64 on the host.

The environment is mounted in unkernel's Debian 13 guest (aarch64, glibc 2.41),
so aarch64 packages are solved and installed even on an x86-64 host.
Post-link scripts are not run, since they cannot run on the host.

Usage: python mkenv.py PREFIX SPEC [SPEC ...]
PREFIX must be the path the guest mounts it at (conda embeds the prefix in files).
With PREFIX "-" it only solves, and prints the names of the packages, one per line.
With PLATFORM=linux-64 in the environment it makes an x86-64 environment for the host.
"""

import asyncio
import os
import sys
import time

from rattler import (
    BuildString,
    Channel,
    GenericVirtualPackage,
    PackageName,
    Platform,
    Version,
    install,
    solve,
)

CHANNELS = ["robostack-jazzy", "conda-forge"]
PLATFORM = os.environ.get("PLATFORM", "linux-aarch64")
# Virtual packages matching unkernel's Debian 13 guest
VIRTUAL_PACKAGES = [
    ("__glibc", "2.41"),
    ("__linux", "7.3"),
    ("__unix", "0"),
]


async def main(prefix: str, specs: list[str]) -> None:
    t = time.time()
    vps = [
        GenericVirtualPackage(PackageName(n), Version(v), BuildString("0"))
        for n, v in VIRTUAL_PACKAGES
    ]
    records = await solve(
        [Channel(c) for c in CHANNELS],
        specs,
        platforms=[PLATFORM, "noarch"],
        virtual_packages=vps,
        timestamp_policy="allow-missing",
    )
    if prefix == "-":
        print("\n".join(sorted(r.name.normalized for r in records)))
        return
    print(f"solved {len(records)} packages in {time.time() - t:.0f}s", flush=True)
    await install(
        records,
        prefix,
        platform=Platform(PLATFORM),
        # Some post-link scripts are aarch64 programs that cannot run on the host
        execute_link_scripts=False,
        show_progress=False,
    )
    print(f"installed to {prefix} in {time.time() - t:.0f}s")


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit("usage: mkenv.py PREFIX SPEC [SPEC ...]")
    asyncio.run(main(sys.argv[1], sys.argv[2:]))
