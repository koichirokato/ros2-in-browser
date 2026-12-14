// A small static server for dist/ with Range support, for local testing.
// Usage: node serve.mjs [--isolate] [--log] [port]
//   --isolate: send COOP / COEP headers. Without it the server behaves like GitHub Pages,
//              and the service worker (sw.js) adds them instead.
//   --log: print "erofs <bytes>" for each response with part of a disk image: the bytes sent (check.mjs counts them).
//   --latency=MS, --rate=MBIT: wait MS ms before each response, and send at most MBIT Mbit/s in all,
//              to see how the page does over a real network.
import { createServer } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";

const args = process.argv.slice(2);
const isolate = args.includes("--isolate");
const log = args.includes("--log");
const port = Number(args.find((a) => /^\d+$/.test(a)) ?? 8080);
const opt = (name) => Number(args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? 0);
const latency = opt("latency"), rate = opt("rate") * 1e6 / 8;   // bytes per second
// One link for every response: each piece of data waits for the ones sent before it
let linkFree = 0;
async function send(stream, res, file) {
  let sent = 0;
  res.on("close", () => stream.destroy());
  try {
    for await (const b of stream) {
      if (rate) {
        linkFree = Math.max(linkFree, Date.now()) + b.length / rate * 1000;
        await new Promise((r) => setTimeout(r, linkFree - Date.now()));
      }
      if (res.destroyed) break;
      sent += b.length;
      if (!res.write(b)) await new Promise((r) => {
        const go = () => { res.off("drain", go); res.off("close", go); r(); };
        res.on("drain", go).on("close", go);
      });
    }
  } catch {}   // the client went away
  res.end();
  if (log && file.endsWith(".erofs")) console.log(`erofs ${sent}`);
}
const root = new URL("./dist/", import.meta.url).pathname;
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json" };

createServer((req, res) => setTimeout(() => handle(req, res), latency)).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}/ ${isolate ? "(COOP/COEP)" : ""}`));

function handle(req, res) {
  let path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (path.endsWith("/")) path += "index.html";
  const file = join(root, normalize(path));
  let st;
  try { st = statSync(file); } catch { res.writeHead(404).end(); return; }
  const h = { "Content-Type": types[extname(file)] ?? "application/octet-stream", "Accept-Ranges": "bytes", "Cache-Control": "no-cache" };
  if (isolate) Object.assign(h, { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" });
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (m) {
    const start = m[1] ? Number(m[1]) : st.size - Number(m[2]);
    const end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
    res.writeHead(206, { ...h, "Content-Range": `bytes ${start}-${end}/${st.size}`, "Content-Length": end - start + 1 });
    if (req.method === "HEAD") return res.end();
    send(createReadStream(file, { start, end }), res, file);
  } else {
    res.writeHead(200, { ...h, "Content-Length": st.size });
    if (req.method === "HEAD") return res.end();
    send(createReadStream(file), res, file);
  }
}
