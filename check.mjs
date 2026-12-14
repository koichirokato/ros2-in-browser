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
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 1100, height: 700 } });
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
await p.click(".pane.active");
// Type like a user and time until the first "Publishing" shows (the first run fetches files over HTTP as it goes)
for (const [name, cmd] of [["ros2 run demo_nodes_cpp talker (1st)", "ros2 run demo_nodes_cpp talker"],
                           ["ros2 run demo_nodes_cpp talker (2nd)", "ros2 run demo_nodes_cpp talker"],
                           ["ros2 run demo_nodes_py talker (1st)", "ros2 run demo_nodes_py talker"]]) {
  await run("clear", /~/);
  const n0 = await count(/Publishing/), t = Date.now(), before = bytes;
  await p.keyboard.type(cmd + "\n");
  await waitFor(/Publishing/, n0, 300000);
  console.log(`${name}: first Publishing after ${((Date.now() - t) / 1000).toFixed(1)}s, ${((bytes - before) / 1048576).toFixed(1)} MiB`);
  await p.waitForTimeout(3000);
  await p.keyboard.press("Control+C");
  await p.waitForTimeout(2000);
}
// Tabs: a talker on the console, a listener in a new tab
await run("clear", /~/);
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
await run("clear", /~/);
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
await run("clear", /~/);
const t5 = Date.now();
await run("ros2 run tf2_ros static_transform_publisher --x 1 --frame-id map --child-frame-id base_link & ros2 run tf2_ros tf2_echo map base_link",
  /Translation: \[1\.000, 0\.000, 0\.000\]/, 300000);
console.log(`Add-on tf: tf2_echo got the static transform after ${((Date.now() - t5) / 1000).toFixed(1)}s, erofs bytes fetched: ${((bytes - before4) / 1048576).toFixed(1)} MiB`);
await p.keyboard.press("Control+C");
await p.keyboard.type("kill %1\n");
await b.close();
process.exit(0);
