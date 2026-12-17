# ROS 2 in the browser

A page that runs ROS 2 Jazzy inside the browser, built on the SDK of [unkernel](https://github.com/pithings/unkernel) (Linux compiled to WebAssembly). Open the URL and Debian 13 boots in the tab with ROS 2 Jazzy (RoboStack, linux-aarch64) already mounted, so `ros2 run` works right away: no install and no disk import.

![The page](docs/web-page.png)

Each tab is its own terminal: the first is the guest's console, and **+ New tab** (or Alt+T) opens another shell, so a talker and a listener can run side by side. `exit` or × closes a tab.

![A talker on the console and a listener in a new tab](docs/tabs.gif)

To run several nodes in one terminal, tmux is in the image too: here `tmux`, `Ctrl+b %` to split it, a C++ talker on the left and a Python listener on the right.

![A talker and a listener side by side in tmux](docs/tmux.gif)

More packages come as add-ons, chosen in the URL: `?addons=tf` adds tf2 and robot_state_publisher, `?addons=camera` v4l2_camera, `?addons=teleop` teleop_twist_joy (see [Add-ons](#add-ons)).

### Links

`addons` chooses the add-ons (and `wisp` joins ROS 2 on your PC: [ROS 2 on your PC](#ros-2-on-your-pc)), so these are the pages to link to, on the site published from this repository ([https://koichirokato.github.io/ros2-in-browser/](https://koichirokato.github.io/ros2-in-browser/)):

| Link | For |
| --- | --- |
| [`/`](https://koichirokato.github.io/ros2-in-browser/) | `ros2 run`, talker and listener; the Topics, Plot and Sim panels |
| [`/?addons=tf`](https://koichirokato.github.io/ros2-in-browser/?addons=tf) | tf2 (`tf2_echo`, `static_transform_publisher`); TF in the 3D panel and the Sim's `/tf` |
| [`/?addons=camera`](https://koichirokato.github.io/ros2-in-browser/?addons=camera) | the browser's camera (`v4l2_camera_node`) and `show_image` |
| [`/?addons=teleop`](https://koichirokato.github.io/ros2-in-browser/?addons=teleop) | the Gamepad panel driving `/cmd_vel` through `teleop_twist_joy` |
| [`/?addons=tf,teleop`](https://koichirokato.github.io/ros2-in-browser/?addons=tf,teleop) | all the panels: drive the Sim with the Gamepad, and see it in 3D with TF |
| [`/?addons=tf,camera,teleop`](https://koichirokato.github.io/ros2-in-browser/?addons=tf,camera,teleop) | everything |

### Camera

The browser's camera is the guest's `/dev/video0` (V4L2, up to 1280x720 at 30 frames a second). Open the page with `?addons=camera`, and [v4l2_camera](https://github.com/tier4/ros2_v4l2_camera) publishes it on `/image_raw`:

```sh
ros2 run v4l2_camera v4l2_camera_node    # 640x480 by default; the browser asks for the camera here
show_image                               # in a new tab: show /image_raw in a panel on the page
```

The browser asks for the camera only when a program starts streaming from `/dev/video0`, and lets it go when it stops.

`show_image [TOPIC]` (default `/image_raw`) shows any `sensor_msgs/Image` topic in rgb8, bgr8, rgba8, bgra8, mono8 or yuv422_yuy2, with or without the add-on. It subscribes with rclpy and sends the frames to the page over vsock, which draws them on a canvas; × on the panel stops it. Here with Chromium's fake camera:

![v4l2_camera on the console, show_image in a new tab](docs/camera.gif)

### Panels

The buttons at the right of the tabs open panels that work with ROS 2 from the page. **Topics** lists the topics in the graph with their types; click one to see its latest message, as `ros2 topic echo` prints it (5 a second at most).

![A talker on the console, its topic in the Topics panel](docs/topics.gif)

**Gamepad** draws a gamepad that publishes `/joy` (`sensor_msgs/Joy`), as the joy package does for a real one, so no gamepad is needed: drag its sticks with the mouse or a finger, press its buttons, or, while the panel has the focus, use W A S D or the arrow keys for the left stick and Space for A. When a real gamepad is connected (the browser's Gamepad API), it is used instead, and the drawing follows it.

`/joy` has the layout of joy's `game_controller_node`, 20 a second: `axes` are the left stick's X and Y, the right stick's X and Y (positive left and up), then the left and right triggers (0 released, -1 pressed); `buttons` are A, B, X, Y, Back, Guide, Start, the sticks' buttons, LB, RB, then the D-pad's up, down, left and right (and 6 more a gamepad may have). So what reads `/joy` works as with a real gamepad. To drive with it, turn `/joy` into `/cmd_vel` with [teleop_twist_joy](https://github.com/ros2/teleop_twist_joy), in the `teleop` add-on (`?addons=teleop`). Its defaults are for an older layout, so name the enable button (A) and the left stick's axes:

```sh
ros2 run teleop_twist_joy teleop_node --ros-args -p enable_button:=0 -p axis_linear.x:=1 -p axis_angular.yaw:=0
```

It drives only while A is held, a dead man's switch: up is forward (`linear.x`, 0.5 m/s at most) and left a left turn (`angular.z`, 0.5 rad/s). A mouse cannot drag the stick and hold A at once, so the drawn gamepad holds A while its left stick is dragged (or moved with the keys); let go, and the robot stops. With a real gamepad, hold A yourself.

![teleop_twist_joy and ros2 topic echo /cmd_vel on the console, and the Gamepad panel](docs/gamepad.gif)

**Sim** is a robot in a 2D room, simulated and drawn on the page, for what reads `/cmd_vel` to drive and sensors to look at. It drives as `/cmd_vel` says (`linear.x` and `angular.z`, a differential drive), stops at walls and when `/cmd_vel` has been quiet for half a second, and publishes:

| Topic | Type | |
| --- | --- | --- |
| `/odom` | `nav_msgs/Odometry` | `odom` → `base_link`, 20 a second |
| `/tf` | `tf2_msgs/TFMessage` | the same transform, 20 a second; with `?addons=tf`, which has `tf2_msgs` |
| `/scan` | `sensor_msgs/LaserScan` | frame `base_link`, 360 beams a turn from straight behind, counterclockwise, 0.12 to 8 m, 10 a second |

The robot starts at `odom`'s origin facing +x (right, the red line; +y is up, the green one). Double-click the room to put it back. With the Gamepad panel and teleop_twist_joy (`?addons=teleop`, above), the left stick drives it; with `?addons=tf`, `tf2_echo` follows it:

![tf2_echo odom base_link on the console, the robot driven with the Gamepad panel](docs/sim.gif)

**Plot** draws numbers in messages over the last 20 seconds, as `rqt_plot` does. Add a field as `TOPIC/FIELD` in its box (an array's item by its index: `/scan/ranges/180`), click a number in the Topics panel, or run `plot` in a terminal, which opens the panel:

```sh
plot /odom/pose/pose/position/x /odom/pose/pose/position/y
```

Hover for the values at a time, and click the plot to pause it; × in the legend removes a line.

![plot in a terminal, the Sim robot driven in a circle by ros2 topic pub](docs/plot.gif)

**3D** shows in 3D what RViz would, drawn with [three.js](https://threejs.org/) (WebGL):

- TF (`/tf`, `/tf_static`; with `?addons=tf`, which has `tf2_msgs`): each frame's axes (x red, y green, z blue) and name, and a line to its parent
- `sensor_msgs/LaserScan`: the points; `nav_msgs/Odometry`: the path
- `visualization_msgs/Marker` and `MarkerArray`: cubes, spheres, cylinders, arrows, lines, points and text (not meshes or triangle lists)

The topics of those types are found in the graph, each with a box to hide it. Everything is drawn in the fixed frame, chosen in the panel (`map`, `odom` or the first root by default). Drag to turn the view, Shift-drag or right-drag to move it, and use the wheel to zoom. three.js (about 2 MB) is fetched when the panel first opens.

![The Sim robot and a marker cube in the 3D panel](docs/view3d.gif)

The panels go through `browser_bridge`, a guest program (rclpy) that the page starts on pipes when a panel first needs it (it takes 10 to 15 s), and that publishes and subscribes for them. From JavaScript, with `bridge.js`:

```js
await bridge.start();                                                         // a panel's button starts it too
const stop = bridge.subscribe("/chatter", (msg) => console.log(msg.data));   // the type is the publishers'
const pub = bridge.publisher("/cmd_vel", "geometry_msgs/msg/Twist");
pub.publish({ linear: { x: 0.5 } });                                          // fields left out keep their defaults
pub.publish({ header: { stamp: "now" } });                                    // a Time as "now": the guest's time now
await bridge.topics();                                                        // [["/chatter", ["std_msgs/msg/String"]], ...] (it does not start the bridge)
```

Messages are plain objects, as JSON: arrays are lists, and NaN and infinities in messages that arrive are `null` (JSON has neither). A subscription waits until the topic has a publisher, and takes its QoS (best effort if one of them is, transient local if all of them are, so a latched `/tf_static` published later arrives), and `{ rate: HZ }` limits how many messages a second reach the page. Images are better shown with `show_image`, which sends their bytes as they are.

### ROS 2 on your PC

The page's ROS 2 can join the ROS 2 on another machine, such as a PC on the same network as a phone: then the PC's `ros2 topic list` shows the page's topics, and the panels show the PC's (the Topics panel lists them, Plot and 3D draw them, the Sim drives by the PC's `/cmd_vel`, and the Gamepad's `/joy` reaches the PC). A browser cannot open TCP connections, so the page sends the guest's TCP over a WebSocket to a [Wisp](https://github.com/MercuryWorkshop/wisp-protocol) server on the PC, and ROS 2 talks over [rmw_zenoh](https://github.com/ros2/rmw_zenoh): a Zenoh router in the guest joins the Zenoh router on the PC.

On the PC (ROS 2 Jazzy with `ros-jazzy-rmw-zenoh-cpp`, and Node.js):

```sh
# the Zenoh router; the PC's ROS 2 programs use rmw_zenoh too
export RMW_IMPLEMENTATION=rmw_zenoh_cpp
ros2 run rmw_zenoh_cpp rmw_zenohd
# in another terminal: the Wisp server, on port 8080, that lets the page reach the router's port (7447) only
npx -y -p @mercuryworkshop/wisp-js@0.5.4 wisp-js-server -H 0.0.0.0 -P 8080 \
  -O '{"allow_private_ips": true, "port_whitelist": [7447], "allow_udp_streams": false}'
```

Then open the page with the PC's address on the network in `?wisp=`, here 192.168.1.10:

[`https://koichirokato.github.io/ros2-in-browser/?wisp=ws://192.168.1.10:8080`](https://koichirokato.github.io/ros2-in-browser/?wisp=ws://192.168.1.10:8080)

and in other terminals on the PC, `export RMW_IMPLEMENTATION=rmw_zenoh_cpp` before `ros2 ...`. `?zenoh=tcp/HOST:PORT` names another router (by default the host of `?wisp=`, port 7447), and `?wisp=` goes with `?addons=` as usual.

- Chrome asks once for access to devices on the local network: allow it. From the published page (HTTPS), a `ws://` address works only as a private IP address (192.168.x.x, 10.x.x.x, 172.16-31.x.x) or a `.local` name; elsewhere, use `wss://` with a certificate the browser trusts.
- Chrome on an iPhone (WebKit) does not allow `ws://` from an HTTPS page: use `wss://`.
- Everything the PC and the page send each other goes through the Wisp server; camera images are large (640x480 rgb8 at 30 a second is 27 MB/s), so lower their size and rate.
- The PC's ROS 2 must use rmw_zenoh: one that uses DDS does not see the page's nodes.

Known limitations: [docs/limitations.md](docs/limitations.md).

## How it works

| File | What it is |
| --- | --- |
| `debian.<hash>.erofs` | unkernel's Debian 13 image (78 MB), downloaded from unkernel's GitHub release |
| `ros.<hash>.erofs` | RoboStack's ROS 2 Jazzy (`/opt/rosenv`) as lzma-compressed erofs (97 MB), without the files not needed at run time |
| `addon-<name>.<hash>.erofs` | An add-on's packages ([`scripts/addons.txt`](scripts/addons.txt)), mounted over `ros.erofs` when the URL asks for it |
| `sw.js` | Service worker: adds COOP / COEP headers, and keeps what was fetched of the images |
| `viewer.js`, `guest/show_image` | The image panels: `show_image` sends an image topic's frames over vsock (port 5100) and `viewer.js` draws them |
| `bridge.js`, `guest/browser_bridge` | The bridge: the page publishes and subscribes to topics through a guest program (rclpy), as JSON lines on its stdin and stdout |
| `panels.js`, `topics.js`, `gamepad.js`, `sim.js`, `plot.js`, `view3d.js` | The panels, in a column at the right of the terminals (which narrow while one is open): Topics, Gamepad, Sim, Plot, 3D (`plot` in the guest is a host command that opens it) |
| `main.js` | Boots the kernel in a worker with the browser's camera (`createCamera()`), attaches `ros.erofs` as `/dev/wdb` (and the add-ons after it) and mounts it at `/opt/rosenv`; each new tab is a shell on its own pty (`vm.spawn`) |

- The disks are read lazily with HTTP Range requests: only what is used is downloaded. The page is ready in about 1.5 s.
- The files the demos read (`ros2 run` and its libraries, [`scripts/ros-hot.txt`](scripts/ros-hot.txt)) are packed first in `ros.erofs`, and a header at its start has the SDK fetch them (39 MB) in the background once it is mounted, in a few large requests, while you type the first command.
- The service worker keeps the parts of the images that were fetched in the Cache API, so a second visit downloads nothing. The images are named by their content, so a new build is fetched again and the old one's cache is deleted.
- GitHub Pages cannot set response headers. The service worker adds COOP / COEP, so the page is cross-origin isolated and runs on several CPUs (2 by default). On the first visit the page registers the service worker and reloads once.
- GitHub Pages limits files to 100 MB. `ros.erofs` fits in one file: build and lint tools (CMake, cppcheck, flake8, pytest, …), Tcl/Tk, static libraries and the like are left out ([`scripts/ros-exclude.txt`](scripts/ros-exclude.txt)), and it is compressed with lzma.

## Measurements (Chromium, 2 CPUs)

`node check.mjs`, from a local server, and `node check.mjs --latency=40 --rate=50`, through a simulated network (40 ms before each response, 50 Mbit/s). "Before" is the version without the ordered image and the service worker's cache.

| Action | Local | 50 Mbit/s | 50 Mbit/s, before | Downloaded (before) |
| --- | --- | --- | --- | --- |
| Open the page until ready | 1.4 s | 5.0 s | 4.9 s | - |
| `ros2 run demo_nodes_cpp talker` until the first message (1st run) | 10.2 s | 14.7 s | 24.7 s | 40 MB (76 MB) |
| The same (2nd run) | 4.1 s | 4.5 s | 4.1 s | 0 |
| `ros2 run demo_nodes_py talker` until the first message (1st run) | 7.6 s | 8.4 s | 8.2 s | 0 (8 MB) |
| Python listener in a new tab hears the C++ talker on the console | 6.6 s | 7.5 s | 6.7 s | - |
| Second visit: open the page until ready | 0.9 s | 3.4 s | 4.7 s | - |
| Second visit: the C++ talker until the first message | 10.5 s | 10.7 s | 23.7 s | 0 (87 MB) |

The first run downloads less because the files it reads are packed together. The rest of its time is decompressing them and starting Python.

With `?addons=camera` and Chromium's fake camera, from a local server:

| Action | Time |
| --- | --- |
| `v4l2_camera_node` until `ros2 topic hz /image_raw` in a new tab shows a rate | 15.7 s |
| `/image_raw` (640x480, rgb8) | 28 to 29 Hz |
| `show_image` until the first frame is drawn, and the rate drawn | 6.0 s, 28 to 29 fps |

## What made it fast

- **Ship Python bytecode.** The image is read-only, so without `.pyc` files every import compiles again. The `.pyc` files conda installs are validated by timestamp, and the image sets every timestamp to 0 (`-T0`), so they were never used. `build.sh` rewrites all of them as `unchecked-hash` with the host's Python 3.14 (`compileall -f --invalidation-mode unchecked-hash`). This took the first `ros2 run` from 41 s to 13 s, and `ros2 pkg list` from 11.4 s to 4.0 s.
- **Read 1 MiB per request** (`chunkSize`).
- **Pack the files that are read first, and fetch them ahead.** mkfs.erofs writes a file's data where it first meets the file, so `build.sh` adds `.hot/`, hard links to the files in [`scripts/ros-hot.txt`](scripts/ros-hot.txt), which sorts before every other directory (it stays in the image as `/opt/rosenv/.hot`). With `-Eall-fragments` all file data is one compressed stream in that order, so the hot files are one range near the start of the image. [`scripts/prefetch-header.py`](scripts/prefetch-header.py) writes unkernel's distro header into the image's first bytes (erofs leaves them unused): the metadata is fetched when the page opens, and the hot range in the background once the guest reads in it. The C++ talker's first run downloads 40 MB instead of 76 MB, and the Python demos nothing more.
- **Keep the images in the browser.** The service worker answers the Range requests for `*.erofs` from the Cache API, in 1 MiB chunks, and caches the chunks it fetches.
- **Compress with lzma, with a small dictionary.** With the default dictionary (up to 8 MiB) unkernel's kernel cannot mount the image (`Cannot allocate memory`: it cannot allocate the dictionary in one piece). A 256 KiB dictionary (`-zlzma,level=109,dictsize=262144 -C262144`) mounts. Compared with lz4hc (239 MB), the image is 96 MB, so less is downloaded; the first C++ talker is 2 to 3 s slower (decompression), while the second one (8.7 s → 5.1 s) and the first Python talker (16.8 s → 9.9 s) are faster.

## Add-ons

An add-on is a set of extra ROS 2 packages in an image of its own. Name the add-ons in the URL, separated by commas, and the page attaches their images as more disks and joins them over `ros.erofs` with a read-only overlayfs at `/opt/rosenv`:

```
https://<the page>/?addons=tf
```

| Add-on | Packages | Image |
| --- | --- | --- |
| `tf` | `tf2_ros` (`static_transform_publisher`, `tf2_echo`, `tf2_monitor`), `robot_state_publisher` | 1.2 MB |
| `camera` | `v4l2_camera` (`v4l2_camera_node`), and of OpenCV the libraries it links | 23 MB |
| `teleop` | `teleop_twist_joy` (`teleop_node`: `/joy` to `/cmd_vel`) | 0.6 MB |

```sh
ros2 run tf2_ros static_transform_publisher --x 1 --frame-id map --child-frame-id base_link &
ros2 run tf2_ros tf2_echo map base_link
```

- The add-ons are chosen when the page opens; to change them, open the page with another URL. The kernel takes 16 disks, so at most 14 add-ons at once (the Debian image and `ros.erofs` are the other two).
- An add-on's image is fetched like the others: lazily, and kept by the service worker.

To add one, add a line `NAME SPEC [SPEC ...]` to [`scripts/addons.txt`](scripts/addons.txt) and build again. `build.sh` solves the base specs and all the add-ons' specs together, so every image has the same versions of what they share, then [`scripts/split.py`](scripts/split.py) sorts the files by package:

- `ros.erofs` gets the packages the base specs need, and an add-on the packages its specs need that the base does not. A package that two add-ons need goes into both, so each works on its own (overlayfs shows one copy).
- An add-on keeps whole its ROS packages, pure Python packages and the packages its specs name. Of its other dependencies only the shared libraries its programs link are kept: OpenCV, for one, pulls in Qt, ffmpeg and more that a node never loads. So their data files, plugins loaded at run time and Python modules with compiled parts (`cv2`, …) are left out, unless the base has them; `split.py` names the Python modules it leaves out.
- Each image must stay under GitHub Pages' 100 MB file limit (`build.sh` warns).

## Build and test

Requires Node.js, Python 3 and `mkfs.erofs` 1.8 or later (erofs-utils), for lzma's `dictsize`. Without it (Ubuntu 24.04 ships 1.7), `build.sh` builds erofs-utils 1.8 from source, which needs git, autoconf, automake, libtool, pkg-config, liblzma-dev and uuid-dev.

```sh
./build.sh                 # build into dist/ (about 3 minutes the first time)
node serve.mjs 8080        # serve at http://127.0.0.1:8080/ (with Range support)
node check.mjs             # open it in Chromium, take the measurements above and try the tf and camera add-ons and the bridge (needs Playwright)
node check.mjs --latency=40 --rate=50   # the same through a simulated 50 Mbit/s network
node scripts/hot-files.mjs # list the files the demos read into scripts/ros-hot.txt (then build again)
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
| three.js (`vendor/three/`) | MIT | <https://github.com/mrdoob/three.js> |
