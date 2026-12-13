// Serve dist/ locally, open it in Chromium and check that ROS 2 runs.
// Usage: node check.mjs [--isolate]
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";

const isolate = process.argv.includes("--isolate");
const srv = spawn(process.execPath, ["serve.mjs", "8099", ...(isolate ? ["--isolate"] : [])], { cwd: new URL(".", import.meta.url).pathname, stdio: "inherit" });
await new Promise((r) => setTimeout(r, 500));
process.on("exit", () => srv.kill());   // also when a step throws
mkdirSync("out", { recursive: true });
// A fake camera (a test pattern), allowed without asking
const b = await chromium.launch({ args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
const ctx = await b.newContext({ viewport: { width: 1100, height: 700 } });
await ctx.grantPermissions(["camera"], { origin: "http://127.0.0.1:8099" });
const p = await ctx.newPage();
let bytes = 0;
p.on("response", async (r) => { if (/\.erofs$/.test(r.url())) bytes += Number((await r.allHeaders())["content-length"] ?? 0); });
p.on("console", (m) => /\[page\]|error/i.test(m.text()) && console.log("console:", m.text().slice(0, 200)));
const t0 = Date.now();
const sec = () => ((Date.now() - t0) / 1000).toFixed(1) + "s";
await p.goto("http://127.0.0.1:8099/");
await p.waitForFunction(() => /^(Ready|Failed)/.test(document.getElementById("status")?.textContent ?? ""), null, { timeout: 300000 });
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
// Camera: v4l2_camera publishes the browser's camera (/dev/video0) on /image_raw; measure the rate in a new tab
await p.click(".pane.active");
await p.keyboard.press("Control+C");   // the talker still runs on the console
await p.waitForTimeout(2000);
await clear();
await p.keyboard.type("ros2 run v4l2_camera v4l2_camera_node\n");
const tcam = Date.now();
await p.click("#new-tab");
await run("echo @@$((6*7))", /@@42/);
await run("ros2 topic hz /image_raw", /average rate/, 300000);
console.log(`Camera: first ros2 topic hz output ${((Date.now() - tcam) / 1000).toFixed(1)}s after starting the node`);
await p.waitForTimeout(15000);
const rates = await p.evaluate(() => document.querySelector(".pane.active .xterm-rows").innerText.match(/average rate: [0-9.]+/g));
console.log(`Camera: 640x480 /image_raw, ${rates.at(-1)} Hz`);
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
await p.click(".view button");   // closing the panel ends show_image
await waitFor(/~ ⇒ $/m, 0, 30000).catch(() => {});
console.log(`erofs bytes fetched: ${(bytes / 1048576).toFixed(1)} MiB`);
await b.close();
process.exit(0);
