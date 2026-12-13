# ROS 2 in the browser

A page that runs ROS 2 Jazzy inside the browser, built on the SDK of [unkernel](https://github.com/pithings/unkernel) (Linux compiled to WebAssembly). Open the URL and Debian 13 boots in the tab with ROS 2 Jazzy (RoboStack, linux-aarch64) already mounted, so `ros2 run` works right away: no install and no disk import.

![The page](docs/web-page.png)

Each tab is its own terminal: the first is the guest's console, and **+ New tab** (or Alt+T) opens another shell, so a talker and a listener can run side by side. `exit` or × closes a tab.

![A talker on the console and a listener in a new tab](docs/tabs.gif)

To run several nodes in one terminal, tmux is in the image too: here `tmux`, `Ctrl+b %` to split it, a C++ talker on the left and a Python listener on the right.

![A talker and a listener side by side in tmux](docs/tmux.gif)

### Camera

The browser's camera is the guest's `/dev/video0` (V4L2, up to 1280x720 at 30 frames a second), so [v4l2_camera](https://github.com/tier4/ros2_v4l2_camera) publishes it on `/image_raw`:

```sh
ros2 run v4l2_camera v4l2_camera_node    # 640x480 by default; the browser asks for the camera here
show_image                               # in a new tab: show /image_raw in a panel on the page
```

The browser asks for the camera only when a program starts streaming from `/dev/video0`, and lets it go when it stops.

`show_image [TOPIC]` (default `/image_raw`) shows any `sensor_msgs/Image` topic in rgb8, bgr8, rgba8, bgra8, mono8 or yuv422_yuy2. It subscribes with rclpy and sends the frames to the page over vsock, which draws them on a canvas; × on the panel stops it. Here with Chromium's fake camera:

![v4l2_camera on the console, show_image in a new tab](docs/camera.gif)

Known limitations: [docs/limitations.md](docs/limitations.md).

## How it works

| File | What it is |
| --- | --- |
| `debian.erofs` | unkernel's Debian 13 image (78 MB), downloaded from unkernel's GitHub release |
| `ros.erofs` | RoboStack's ROS 2 Jazzy (`/opt/rosenv`) as lzma-compressed erofs (97 MB), without the files not needed at run time |
| `ros-extra.erofs` | The extra packages (v4l2_camera and the parts of OpenCV it links), 23 MB, joined over `ros.erofs` with overlayfs |
| `sw.js` | Service worker: adds COOP / COEP headers |
| `viewer.js`, `guest/show_image` | The image panels: `show_image` sends an image topic's frames over vsock (port 5100) and `viewer.js` draws them |
| `main.js` | Boots the kernel in a worker with the browser's camera (`createCamera()`), attaches `ros.erofs` and `ros-extra.erofs` as `/dev/wdb` and `/dev/wdc` and mounts them at `/opt/rosenv`; each new tab is a shell on its own pty (`vm.spawn`) |

- The disks are read lazily with HTTP Range requests: only what is used is downloaded. The page is ready in about 1.5 s.
- GitHub Pages cannot set response headers. The service worker adds COOP / COEP, so the page is cross-origin isolated and runs on several CPUs (2 by default). On the first visit the page registers the service worker and reloads once.
- GitHub Pages limits files to 100 MB. `ros.erofs` fits in one file: build and lint tools (CMake, cppcheck, flake8, pytest, …), Tcl/Tk, static libraries and the like are left out ([`scripts/ros-exclude.txt`](scripts/ros-exclude.txt)), and it is compressed with lzma.
- Extra packages (`EXTRA_SPECS` in `build.sh`) go into `ros-extra.erofs`. v4l2_camera pulls in OpenCV, and OpenCV pulls in Qt, OpenVINO, ffmpeg and more (about 1 GB), while the node links only a few libraries: [`scripts/prune.py`](scripts/prune.py) keeps, of the non-ROS packages the extra ones pull in, only the shared libraries that ROS 2 links, and [`scripts/split.py`](scripts/split.py) splits the environment into the two images.

## Measurements (Chromium, local server, 2 CPUs)

| Action | Time | Downloaded |
| --- | --- | --- |
| Open the page until ready | 1.5 s | - |
| `ros2 run demo_nodes_cpp talker` until the first message (1st run) | 8.0 s | 32 MB |
| The same (2nd run) | 4.5 s | 0 |
| `ros2 run demo_nodes_py talker` until the first message (1st run) | 9.4 s | 8 MB |
| Python listener in a new tab hears the C++ talker on the console | 8.3 s | - |
| `v4l2_camera_node` until `ros2 topic hz /image_raw` in a new tab shows a rate (Chromium's fake camera) | 15.7 s | - |
| `/image_raw` (640x480, rgb8) | 28 to 29 Hz | - |
| `show_image` until the first frame is drawn, and the rate drawn | 5.6 s, 28 to 30 fps | - |

Served over the network, the first run also waits for the downloads. The runs start once the console has sourced the ROS 2 environment, which itself reads about 40 MB after the page is ready.

## What made it fast

- **Ship Python bytecode.** The image is read-only, so without `.pyc` files every import compiles again. The `.pyc` files conda installs are validated by timestamp, and the image sets every timestamp to 0 (`-T0`), so they were never used. `build.sh` rewrites all of them as `unchecked-hash` with the host's Python 3.14 (`compileall -f --invalidation-mode unchecked-hash`). This took the first `ros2 run` from 41 s to 13 s, and `ros2 pkg list` from 11.4 s to 4.0 s.
- **Read 1 MiB per request** (`chunkSize`).
- **Compress with lzma, with a small dictionary.** With the default dictionary (up to 8 MiB) unkernel's kernel cannot mount the image (`Cannot allocate memory`: it cannot allocate the dictionary in one piece). A 256 KiB dictionary (`-zlzma,level=109,dictsize=262144 -C262144`) mounts. Compared with lz4hc (239 MB), the image is 96 MB, so less is downloaded; the first C++ talker is 2 to 3 s slower (decompression), while the second one (8.7 s → 5.1 s) and the first Python talker (16.8 s → 9.9 s) are faster.

## Build and test

Requires Node.js, Python 3, readelf (binutils) and `mkfs.erofs` 1.8 or later (erofs-utils), for lzma's `dictsize`. Without it (Ubuntu 24.04 ships 1.7), `build.sh` builds erofs-utils 1.8 from source, which needs git, autoconf, automake, libtool, pkg-config, liblzma-dev and uuid-dev.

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
| ROS 2 Jazzy and its dependencies (`ros.erofs`, RoboStack / conda-forge) | Each package's license (mostly Apache-2.0 and BSD) | <https://robostack.github.io/>, <https://conda-forge.org/> |
| xterm.js (`vendor/xterm/`) | MIT | <https://github.com/xtermjs/xterm.js> |
