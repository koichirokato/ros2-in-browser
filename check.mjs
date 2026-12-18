// Serve dist/ locally, open it in Chromium and check that ROS 2 runs.
// Usage: node check.mjs [--isolate] [--latency=MS] [--rate=MBIT]
//   --latency, --rate: passed to serve.mjs, to measure over a slower network
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";

const isolate = process.argv.includes("--isolate");
const serveArgs = process.argv.slice(2).filter((a) => /^--(isolate|latency=|rate=)/.test(a));
const srv = spawn(process.execPath, ["serve.mjs", "8099", "--log", ...serveArgs], { cwd: new URL(".", import.meta.url).pathname, stdio: ["ignore", "pipe", "inherit"] });
// The bytes of the disk images that the server sent
let bytes = 0;
srv.stdout.setEncoding("utf8").on("data", (s) => { for (const m of s.matchAll(/^erofs (\d+)$/gm)) bytes += Number(m[1]); });
await new Promise((r) => setTimeout(r, 500));
process.on("exit", () => srv.kill());   // also when a step throws
mkdirSync("out", { recursive: true });
// A fake camera (a test pattern), allowed without asking
const b = await chromium.launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
const ctx = await b.newContext({ viewport: { width: 1100, height: 700 } });
await ctx.grantPermissions(["camera"], { origin: "http://127.0.0.1:8099" });
const p = await ctx.newPage();
p.on("console", (m) => /\[page\]|error/i.test(m.text()) && console.log("console:", m.text().slice(0, 200)));
const t0 = Date.now();
const sec = () => ((Date.now() - t0) / 1000).toFixed(1) + "s";
await p.goto("http://127.0.0.1:8099/");
const ready = () => p.waitForFunction(() => /^(Ready|Failed)/.test(document.getElementById("status")?.textContent ?? ""), null, { timeout: 300000 });
await ready();
const st = await p.textContent("#status");
console.log(sec(), st, "crossOriginIsolated:", await p.evaluate(() => crossOriginIsolated));
if (st.startsWith("Failed")) { await b.close(); process.exit(1); }
// Wait until the active tab shows `re` more than `n` times
const waitFor = (re, n = 0, timeout = 120000) => p.waitForFunction(([src, n]) =>
  (document.querySelector(".pane.active .xterm-rows")?.innerText.match(new RegExp(src, "g")) ?? []).length > n, [re.source, n], { timeout });
const count = (re) => p.evaluate((src) => (document.querySelector(".pane.active .xterm-rows")?.innerText.match(new RegExp(src, "g")) ?? []).length, re.source);
const run = async (cmd, re, timeout) => { await p.keyboard.type(cmd + "\n"); await waitFor(re, 0, timeout); };
// Clear the active tab and wait until it is: what was on it must not count as new output
const clear = async () => {
  await p.keyboard.type("clear\n");
  await p.waitForFunction(() => !/Publishing|clear/.test(document.querySelector(".pane.active .xterm-rows")?.innerText ?? ""), null, { timeout: 30000 });
};
await p.click(".pane.active");
// Type like a user and time until the first "Publishing" shows (the first run fetches files over HTTP as it goes)
for (const [name, cmd] of [["ros2 run demo_nodes_cpp talker (1st)", "ros2 run demo_nodes_cpp talker"],
                           ["ros2 run demo_nodes_cpp talker (2nd)", "ros2 run demo_nodes_cpp talker"],
                           ["ros2 run demo_nodes_py talker (1st)", "ros2 run demo_nodes_py talker"]]) {
  await clear();
  const n0 = await count(/Publishing/), t = Date.now(), before = bytes;
  await p.keyboard.type(cmd + "\n");
  await waitFor(/Publishing/, n0, 300000);
  console.log(`${name}: first Publishing after ${((Date.now() - t) / 1000).toFixed(1)}s, ${((bytes - before) / 1048576).toFixed(1)} MiB`);
  await p.waitForTimeout(3000);
  await p.keyboard.press("Control+C");
  await p.waitForTimeout(2000);
}
// Tabs: a talker on the console, a listener in a new tab
await clear();
await p.keyboard.type("ros2 run demo_nodes_cpp talker\n");
await p.click("#new-tab");
await run("echo @@$((6*7))", /@@42/);   // the new tab's shell is up
const tt = Date.now();
await run("ros2 run demo_nodes_py listener", /I heard/, 300000);
console.log(`Tabs: listener in tab 2 heard the talker on the console after ${((Date.now() - tt) / 1000).toFixed(1)}s`);
await p.waitForTimeout(3000);
await p.screenshot({ path: `out/page${isolate ? "-isolate" : ""}.png` });
await p.keyboard.press("Control+C");
await p.keyboard.type("exit\n");
await p.waitForFunction(() => document.querySelectorAll(".pane").length === 1, null, { timeout: 30000 });
console.log("Tabs: exit closed the tab");
console.log(`erofs bytes fetched: ${(bytes / 1048576).toFixed(1)} MiB`);
// A second visit: the service worker has kept what was fetched of the images
const before = bytes;
const t2 = Date.now();
await p.reload();
await ready();
console.log(`Second visit: ${await p.textContent("#status")} after ${((Date.now() - t2) / 1000).toFixed(1)}s`);
await p.click(".pane.active");
await clear();
const t3 = Date.now();
await run("ros2 run demo_nodes_cpp talker", /Publishing/, 300000);
console.log(`Second visit: ros2 run demo_nodes_cpp talker: first Publishing after ${((Date.now() - t3) / 1000).toFixed(1)}s, erofs bytes fetched in this visit: ${((bytes - before) / 1048576).toFixed(1)} MiB`);
// An add-on (scripts/addons.txt): tf over the base, chosen in the URL
const t4 = Date.now(), before4 = bytes;
await p.goto("http://127.0.0.1:8099/?addons=tf");
await ready();
const st4 = await p.textContent("#status");
console.log(`Add-on tf: ${st4} after ${((Date.now() - t4) / 1000).toFixed(1)}s`);
if (st4.startsWith("Failed")) { await b.close(); process.exit(1); }
await p.click(".pane.active");
await clear();
const t5 = Date.now();
await run("ros2 run tf2_ros static_transform_publisher --x 1 --frame-id map --child-frame-id base_link & ros2 run tf2_ros tf2_echo map base_link",
  /Translation: \[1\.000, 0\.000, 0\.000\]/, 300000);
console.log(`Add-on tf: tf2_echo got the static transform after ${((Date.now() - t5) / 1000).toFixed(1)}s, erofs bytes fetched: ${((bytes - before4) / 1048576).toFixed(1)} MiB`);
await p.keyboard.press("Control+C");
await p.keyboard.type("kill %1\n");
// The camera add-on: v4l2_camera publishes the browser's camera (/dev/video0) on /image_raw
const t6 = Date.now();
await p.goto("http://127.0.0.1:8099/?addons=camera");   // (the Gamepad panel, below, loads teleop itself)
await ready();
const st6 = await p.textContent("#status");
console.log(`Add-on camera: ${st6} after ${((Date.now() - t6) / 1000).toFixed(1)}s`);
if (st6.startsWith("Failed")) { await b.close(); process.exit(1); }
await p.click(".pane.active");
await clear();
await p.keyboard.type("ros2 run v4l2_camera v4l2_camera_node\n");
const tcam = Date.now();
await p.click("#new-tab");
await run("echo @@$((6*7))", /@@42/);   // the new tab's shell is up
await run("ros2 topic hz /image_raw", /average rate/, 300000);
console.log(`Add-on camera: first ros2 topic hz output ${((Date.now() - tcam) / 1000).toFixed(1)}s after starting the node`);
await p.waitForTimeout(15000);
const rates = await p.evaluate(() => document.querySelector(".pane.active .xterm-rows").innerText.match(/average rate: [0-9.]+/g));
console.log(`Add-on camera: 640x480 /image_raw, ${rates.at(-1)} Hz`);
await p.keyboard.press("Control+C");
// show_image: the frames drawn in a panel on the page
await clear();
const tview = Date.now();
await p.keyboard.type("show_image\n");
await p.waitForFunction(() => / fps/.test(document.querySelector(".view .info")?.textContent ?? ""), null, { timeout: 300000 });
console.log(`show_image: first frame drawn after ${((Date.now() - tview) / 1000).toFixed(1)}s`);
await p.waitForTimeout(10000);
console.log(`show_image: ${await p.textContent(".view .info")}`);
await p.screenshot({ path: "out/camera-view.png" });
await p.click(".view button");   // closing the panel ends show_image: the shell runs what was typed next
await p.click(".pane.active");
await run("echo @@$((7*8))", /@@56/, 30000);
console.log("show_image: closing the panel ended it");
// The bridge (bridge.js, guest/browser_bridge): the Topics panel lists /chatter and shows its messages
await clear();
await p.keyboard.type("ros2 run demo_nodes_cpp talker\n");
const tb = Date.now();
await p.click("#open-topics");
await p.locator(".topics .topic", { hasText: "/chatter" }).click({ timeout: 300000 });
await p.waitForFunction(() => /Hello World/.test(document.querySelector(".topics .echo")?.textContent ?? ""), null, { timeout: 60000 });
console.log(`Topics: /chatter's messages shown ${((Date.now() - tb) / 1000).toFixed(1)}s after opening the panel (the bridge starting)`);
// and a message published from the page, with NaN and "now", comes back
const back = await p.evaluate(() => new Promise((resolve) => {
  const pub = bridge.publisher("/check_scan", "sensor_msgs/msg/LaserScan");
  const t = setInterval(() => pub.publish({ header: { stamp: "now" }, ranges: [1, NaN] }), 300);
  const stop = bridge.subscribe("/check_scan", (m) => { stop(); clearInterval(t); pub.close(); resolve(m); }, { type: "sensor_msgs/msg/LaserScan" });
}));
if (back.header.stamp.sec === 0 || back.ranges[1] !== null) throw new Error("bridge: " + JSON.stringify(back));
console.log("Bridge: a message published from the page came back");
await p.click("#open-topics");   // closes it
await p.click(".pane.active");
await p.keyboard.press("Control+C");
// The Gamepad panel: its left stick pushed up is /joy's axis 1 at 1, and teleop_twist_joy (the teleop
// add-on, which the panel loads and runs) turns that into /cmd_vel forward while A is held, which the
// drawn pad does while its stick is dragged
await clear();
await p.keyboard.type("ros2 topic echo /cmd_vel geometry_msgs/msg/Twist --field linear.x\n");
await p.click("#open-gamepad");
const well = await p.locator(".pad .stick[data-s='0'] .well").boundingBox();
await p.mouse.move(well.x + well.width / 2, well.y + well.height / 2);
await p.mouse.down();
await p.mouse.move(well.x + well.width / 2, well.y - 20, { steps: 5 });
await waitFor(/\n0\.5\b/, 0, 120000);
await p.mouse.up();
console.log("Gamepad: dragging the left stick up drove teleop_twist_joy's /cmd_vel forward (A held by the drag)");
await p.click("#open-gamepad");
await p.click(".pane.active");
await p.keyboard.press("Control+C");
// The Sim panel: /cmd_vel from the guest drives the robot, and its /scan sees the room
await clear();
await p.click("#open-sim");
await p.click(".pane.active");
await p.keyboard.type("ros2 topic pub -r 10 /cmd_vel geometry_msgs/msg/Twist '{linear: {x: 0.5}}'\n");
await p.waitForFunction(() => Number(/x (-?[0-9.]+)/.exec([...document.querySelectorAll(".view .title")].find((t) => t.textContent === "Sim")?.nextElementSibling.textContent ?? "")?.[1]) > 0.5, null, { timeout: 300000 });
const scan = await p.evaluate(() => new Promise((resolve) => { const stop = bridge.subscribe("/scan", (m) => { stop(); resolve(m); }); }));
if (scan.ranges.length !== 360 || !scan.ranges.some((r) => r !== null)) throw new Error("sim: /scan " + JSON.stringify(scan).slice(0, 200));
console.log("Sim: /cmd_vel from the guest drove the robot, and /scan has 360 beams");
// Plot: `plot` in the guest opens the panel and draws the robot's x
await p.keyboard.press("Control+C");
await clear();
await run("plot /odom/pose/pose/position/x && echo @@plotted", /@@plotted/, 120000);
await p.waitForFunction(() => /position\/x -?[0-9]/.test(document.querySelector(".plot .legend")?.textContent ?? ""), null, { timeout: 60000 });
console.log(`Plot: ${await p.textContent(".plot .legend")}`);
await p.click("#open-plot");
// 3D: the Sim's /scan and /odom are found and drawn (WebGL), with a marker published from the guest
await p.click(".pane.active");
await p.keyboard.type("ros2 topic pub -r 2 /marker visualization_msgs/msg/Marker '{header: {frame_id: odom}, type: 1, scale: {x: 1, y: 1, z: 1}, color: {a: 1}}' > /dev/null &\n");
await p.click("#open-3d");
await p.waitForFunction(() => ["/scan", "/odom", "/marker"].every((t) => document.querySelector(".view3d .layers")?.textContent.includes(t)), null, { timeout: 120000 });
// and the Sim's /tf (tf2_msgs, the tf add-on that the page mounted before the bridge started)
await p.waitForFunction(() => /base_link/.test(document.querySelector(".view3d select")?.textContent ?? ""), null, { timeout: 60000 });
console.log(`3D: layers ${await p.textContent(".view3d .layers")}, frames ${await p.textContent(".view3d select")}, WebGL: ${await p.evaluate(() => !!document.querySelector(".view3d canvas")?.getContext("webgl2"))}`);
await p.click("#open-3d");
await p.click(".pane.active");
await p.keyboard.type("kill %1\n");
await p.click("#open-sim");
await b.close();
process.exit(0);
