// Serve dist/ locally, open it in Chromium and check that ROS 2 runs.
// Usage: node check.mjs [--isolate]
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";

const isolate = process.argv.includes("--isolate");
const srv = spawn(process.execPath, ["serve.mjs", "8099", ...(isolate ? ["--isolate"] : [])], { cwd: new URL(".", import.meta.url).pathname, stdio: "inherit" });
await new Promise((r) => setTimeout(r, 500));
process.on("exit", () => srv.kill());
mkdirSync("out", { recursive: true });
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 1100, height: 700 } });
let bytes = 0;
p.on("response", async (r) => { if (/\.erofs$/.test(r.url())) bytes += Number((await r.allHeaders())["content-length"] ?? 0); });
p.on("console", (m) => /\[page\]|error/i.test(m.text()) && console.log("console:", m.text().slice(0, 200)));
const t0 = Date.now();
const sec = () => ((Date.now() - t0) / 1000).toFixed(1) + "s";
await p.goto("http://127.0.0.1:8099/");
await p.waitForFunction(() => /^(Ready|Failed)/.test(document.getElementById("status")?.textContent ?? ""), null, { timeout: 300000 });
const st = await p.textContent("#status");
console.log(sec(), st, "crossOriginIsolated:", await p.evaluate(() => crossOriginIsolated));
if (st.startsWith("Failed")) { await b.close(); srv.kill(); process.exit(1); }
const run = async (cmd, mark, timeout = 120000) => {
  await p.keyboard.type(cmd + "\n");
  await p.waitForFunction((m) => document.querySelector(".pane.active .xterm-rows")?.innerText.includes(m), mark, { timeout });
};
await p.click(".pane.active");
// Type like a user and time until the first "Publishing" shows (the first run fetches files over HTTP as it goes)
const count = () => p.evaluate(() => (document.querySelector(".pane.active .xterm-rows")?.innerText.match(/Publishing/g) ?? []).length);
for (const [name, cmd] of [["ros2 run demo_nodes_cpp talker (1st)", "ros2 run demo_nodes_cpp talker"],
                           ["ros2 run demo_nodes_cpp talker (2nd)", "ros2 run demo_nodes_cpp talker"],
                           ["ros2 run demo_nodes_py talker (1st)", "ros2 run demo_nodes_py talker"]]) {
  await run("clear", "~");
  const n0 = await count(), t = Date.now(), before = bytes;
  await p.keyboard.type(cmd + "\n");
  await p.waitForFunction((n) => (document.querySelector(".pane.active .xterm-rows")?.innerText.match(/Publishing/g) ?? []).length > n, n0, { timeout: 300000 });
  console.log(`${name}: first Publishing after ${((Date.now() - t) / 1000).toFixed(1)}s, ${((bytes - before) / 1048576).toFixed(1)} MiB`);
  await p.waitForTimeout(3000);
  await p.keyboard.press("Control+C");
  await p.waitForTimeout(2000);
}
// Tabs: a talker on the console, a listener in a new tab
await run("clear", "~");
await p.keyboard.type("ros2 run demo_nodes_cpp talker\n");
await p.click("#new-tab");
await p.waitForFunction(() => document.querySelectorAll(".pane").length === 2 && /⇒\s*$/.test(document.querySelector(".pane.active .xterm-rows")?.innerText ?? ""), null, { timeout: 120000 });
const tt = Date.now();
await p.keyboard.type("ros2 run demo_nodes_py listener\n");
await p.waitForFunction(() => /I heard/.test(document.querySelector(".pane.active .xterm-rows")?.innerText ?? ""), null, { timeout: 300000 });
console.log(`Tabs: listener in tab 2 heard the talker on the console after ${((Date.now() - tt) / 1000).toFixed(1)}s`);
await p.waitForTimeout(3000);
await p.screenshot({ path: `out/page${isolate ? "-isolate" : ""}.png` });
await p.keyboard.press("Control+C");
await p.keyboard.type("exit\n");
await p.waitForFunction(() => document.querySelectorAll(".pane").length === 1, null, { timeout: 30000 });
console.log("Tabs: exit closed the tab");
console.log(`erofs bytes fetched: ${(bytes / 1048576).toFixed(1)} MiB`);
await b.close();
srv.kill();
