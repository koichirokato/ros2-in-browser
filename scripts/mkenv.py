"""RoboStack の ROS 2 Jazzy を linux-aarch64 向けにホスト上へ展開する。

unkernel の Debian 13 (aarch64, glibc 2.41) にマウントして使うため、
ホストが x86-64 でも aarch64 のパッケージを解決・展開する。
post-link スクリプトはホストで実行できないので実行しない。

使い方: python mkenv.py PREFIX SPEC [SPEC ...]
PREFIX はゲストでマウントするパスと同じにすること（conda はパスを埋め込むため）。
環境変数 PLATFORM=linux-64 とすると、ホストで使う x86-64 の環境を作る。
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
# unkernel の Debian 13 ゲストに合わせた仮想パッケージ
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
    print(f"solved {len(records)} packages in {time.time() - t:.0f}s", flush=True)
    await install(
        records,
        prefix,
        platform=Platform(PLATFORM),
        # ホストで実行できない aarch64 のスクリプトがあるため、post-link は実行しない
        execute_link_scripts=False,
        show_progress=False,
    )
    print(f"installed to {prefix} in {time.time() - t:.0f}s")


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit("usage: mkenv.py PREFIX SPEC [SPEC ...]")
    asyncio.run(main(sys.argv[1], sys.argv[2:]))
