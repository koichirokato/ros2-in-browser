// dist/ をローカルで配信し、Chromium で開いて ROS 2 が動くかを確かめる。
// 使い方: node check.mjs [--isolate]
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";

const isolate = process.argv.includes("--isolate");
const srv = spawn(process.execPath, ["serve.mjs", "8099", ...(isolate ? ["--isolate"] : [])], { cwd: new URL(".", import.meta.url).pathname, stdio: "inherit" });
await new Promise((r) => setTimeout(r, 500));
mkdirSync("out", { recursive: true });
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 1100, height: 700 } });
let bytes = 0;
p.on("response", async (r) => { if (/\.erofs$/.test(r.url())) bytes += Number((await r.allHeaders())["content-length"] ?? 0); });
p.on("console", (m) => /\[page\]|error/i.test(m.text()) && console.log("console:", m.text().slice(0, 200)));
const t0 = Date.now();
const sec = () => ((Date.now() - t0) / 1000).toFixed(1) + "s";
await p.goto("http://127.0.0.1:8099/");
await p.waitForFunction(() => /準備ができました|失敗しました/.test(document.getElementById("status")?.textContent ?? ""), null, { timeout: 300000 });
const st = await p.textContent("#status");
console.log(sec(), st, "crossOriginIsolated:", await p.evaluate(() => crossOriginIsolated));
if (st.includes("失敗")) { await b.close(); srv.kill(); process.exit(1); }
const run = async (cmd, mark, timeout = 120000) => {
  await p.keyboard.type(cmd + "\n");
  await p.waitForFunction((m) => document.querySelector(".xterm-rows")?.innerText.includes(m), mark, { timeout });
};
await p.click("#term");
// 初回は、使うファイルを HTTP で読みながら動くため遅い。各手順の所要時間を測る
// 利用者と同じように入力し、画面に最初の Publishing が出るまでの時間を測る（1 回目は HTTP で読みながら動く）
const count = () => p.evaluate(() => (document.querySelector(".xterm-rows")?.innerText.match(/Publishing/g) ?? []).length);
for (const [name, cmd] of [["ros2 run demo_nodes_cpp talker（1 回目）", "ros2 run demo_nodes_cpp talker"],
                           ["ros2 run demo_nodes_cpp talker（2 回目）", "ros2 run demo_nodes_cpp talker"],
                           ["ros2 run demo_nodes_py talker（1 回目）", "ros2 run demo_nodes_py talker"]]) {
  await run("clear", "~");
  const n0 = await count(), t = Date.now(), before = bytes;
  await p.keyboard.type(cmd + "\n");
  await p.waitForFunction((n) => (document.querySelector(".xterm-rows")?.innerText.match(/Publishing/g) ?? []).length > n, n0, { timeout: 300000 });
  console.log(`${name}: 最初の Publishing まで ${((Date.now() - t) / 1000).toFixed(1)}s, ${((bytes - before) / 1048576).toFixed(1)} MiB`);
  await p.waitForTimeout(3000);
  await p.keyboard.press("Control+C");
  await p.waitForTimeout(2000);
}
const t2 = Date.now();
await run("(timeout 60 ros2 run demo_nodes_py listener > /tmp/l.log 2>&1 &); timeout 60 ros2 run demo_nodes_cpp talker > /tmp/t.log 2>&1; sleep 1; echo pub=$(grep -c Publishing /tmp/t.log) heard=$(grep -c 'I heard' /tmp/l.log) @@$((7*7))", "@@49", 300000);
console.log(`C++ talker と Python listener（60 秒）: ${(await p.innerText(".xterm-rows")).match(/pub=\d+ heard=\d+/)?.[0]}`);
console.log(`erofs bytes fetched: ${(bytes / 1048576).toFixed(1)} MiB`);
await p.screenshot({ path: `out/page${isolate ? "-isolate" : ""}.png` });
await b.close();
srv.kill();
