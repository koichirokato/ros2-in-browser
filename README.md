# ROS 2 in the browser

A page that runs ROS 2 Jazzy inside the browser, built on the SDK of [unkernel](https://github.com/pithings/unkernel) (Linux compiled to WebAssembly). Open the URL and Debian 13 boots in the tab with ROS 2 Jazzy (RoboStack, linux-aarch64) already mounted, so `ros2 run` works right away: no install and no disk import.

![The page](docs/web-page.png)

Each tab is its own terminal: the first is the guest's console, and **+ New tab** (or Alt+T) opens another shell, so a talker and a listener can run side by side. `exit` or × closes a tab.

![A talker on the console and a listener in a new tab](docs/tabs.gif)

To run several nodes in one terminal, tmux is in the image too: here `tmux`, `Ctrl+b %` to split it, a C++ talker on the left and a Python listener on the right.

![A talker and a listener side by side in tmux](docs/tmux.gif)

## How it works

| File | What it is |
| --- | --- |
| `debian.erofs` | unkernel's Debian 13 image (78 MB), downloaded from unkernel's GitHub release |
| `ros.erofs.000` to `003` | RoboStack's ROS 2 Jazzy (`/opt/rosenv`) as lz4hc-compressed erofs (239 MB), split into 64 MiB parts |
| `sw.js` | Service worker: serves the parts as one file (Range requests included) and adds COOP / COEP headers |
| `main.js` | Boots the kernel in a worker, attaches `ros.erofs` as `/dev/wdb` and mounts it at `/opt/rosenv`; each new tab is a shell on its own pty (`vm.spawn`) |

- The disks are read lazily with HTTP Range requests: only what is used is downloaded. The page is ready in about 1.5 s.
- GitHub Pages cannot set response headers. The service worker adds COOP / COEP, so the page is cross-origin isolated and runs on several CPUs (2 by default). On the first visit the page registers the service worker and reloads once.
- GitHub Pages limits files to 100 MB, so `ros.erofs` is split into parts.

## Measurements (Chromium, local server, 2 CPUs)

| Action | Time | Downloaded |
| --- | --- | --- |
| Open the page until ready | 1.5 s | - |
| `ros2 run demo_nodes_cpp talker` until the first message (1st run) | 13.6 s | 92 MB |
| The same (2nd run) | 8.7 s | 0 |
| `ros2 run demo_nodes_py talker` until the first message (1st run) | 16.8 s | 22 MB |
| Python listener in a new tab hears the C++ talker on the console | 10.0 s | - |

Served over the network, the first run also waits for the downloads.

## What made it fast

- **Ship Python bytecode.** The image is read-only, so without `.pyc` files every import compiles again. The `.pyc` files conda installs are validated by timestamp, and the image sets every timestamp to 0 (`-T0`), so they were never used. `build.sh` rewrites all of them as `unchecked-hash` with the host's Python 3.14 (`compileall -f --invalidation-mode unchecked-hash`). This took the first `ros2 run` from 41 s to 13 s, and `ros2 pkg list` from 11.4 s to 4.0 s.
- **Read 1 MiB per request** (`chunkSize`).
- **Compress with lz4hc.** lzma makes the image 154 MB, but unkernel's kernel cannot mount it (`Cannot allocate memory`).

## Build and test

Requires Node.js, Python 3 and `mkfs.erofs` (erofs-utils).

```sh
./build.sh                 # build into dist/ (about 3 minutes the first time)
node serve.mjs 8080        # serve at http://127.0.0.1:8080/ (with Range support)
node check.mjs             # open it in Chromium and take the measurements above (needs Playwright)
```

`build.sh` installs the ROS 2 environment into `/opt/rosenv` with [`scripts/mkenv.py`](scripts/mkenv.py) (py-rattler). conda embeds the prefix in files, so the guest mounts it at the same path. The host Python 3.14 used to compile bytecode goes into `/opt/rosenv-host`.

## Publish to GitHub Pages

[`.github/workflows/pages.yml`](.github/workflows/pages.yml) builds `dist/` with `build.sh` and publishes it to GitHub Pages. It runs only when started by hand.

1. In the repository's Settings → Pages, set Source to "GitHub Actions".
2. In the Actions tab, choose "pages" and click Run workflow.

GitHub Pages on a private repository needs a paid plan, and a published site is visible to anyone.

## Licenses and what is served

The code in this repository is under the MIT License ([LICENSE](LICENSE)). The published site (`dist/`) contains the following third-party software, each under its own license.

| Component | License | Source |
| --- | --- | --- |
| unkernel SDK and kernel (`vendor/unkernel/`) | MIT (SDK), GPL-2.0-only (Linux kernel) | <https://github.com/pithings/unkernel> (the version in `package.json`) |
| Debian 13 image (`debian.erofs`) | Each package's license (DFSG-compatible) | <https://github.com/pithings/unkernel/releases>, <https://sources.debian.org/> |
| ROS 2 Jazzy and its dependencies (`ros.erofs.*`, RoboStack / conda-forge) | Each package's license (mostly Apache-2.0 and BSD) | <https://robostack.github.io/>, <https://conda-forge.org/> |
| xterm.js (`vendor/xterm/`) | MIT | <https://github.com/xtermjs/xterm.js> |
