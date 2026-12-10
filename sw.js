// Service worker. It does two things:
// 1. Adds COOP / COEP headers so the page is cross-origin isolated (needed for several CPUs).
//    GitHub Pages cannot set response headers (the same approach as coi-serviceworker).
// 2. Serves the large files listed in parts.json (such as ros.erofs) by joining their parts
//    (NAME.000, NAME.001, …), Range requests included. GitHub Pages limits files to 100 MB.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

let manifest;
const parts = () => (manifest ??= fetch(new URL("parts.json", self.registration.scope)).then((r) => (r.ok ? r.json() : {}), () => ({})));

async function serveSplit(req, info, url) {
  const { size, partSize, count } = info;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
  let start = 0, end = size - 1;
  if (m) {
    if (m[1] === "") start = Math.max(0, size - Number(m[2]));
    else { start = Number(m[1]); if (m[2] !== "") end = Math.min(Number(m[2]), size - 1); }
  }
  const headers = { "Content-Type": "application/octet-stream", "Accept-Ranges": "bytes", "Content-Length": String(end - start + 1), "Cross-Origin-Resource-Policy": "same-origin" };
  if (m) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  if (req.method === "HEAD") return new Response(null, { status: m ? 206 : 200, headers });
  // Fetch the needed range of each part in turn and stream them joined
  const body = new ReadableStream({
    async start(ctrl) {
      try {
        for (let i = Math.floor(start / partSize); i <= Math.floor(end / partSize) && i < count; i++) {
          const base = i * partSize, a = Math.max(start, base) - base, b = Math.min(end, base + partSize - 1) - base;
          const r = await fetch(`${url}.${String(i).padStart(3, "0")}`, { headers: { Range: `bytes=${a}-${b}` } });
          if (!r.ok) throw new Error(`${r.status} ${r.url}`);
          const buf = new Uint8Array(await r.arrayBuffer());
          // the server ignored Range and sent the whole part
          ctrl.enqueue(r.status === 206 ? buf : buf.subarray(a, b + 1));
        }
        ctrl.close();
      } catch (e) { ctrl.error(e); }
    },
  });
  return new Response(body, { status: m ? 206 : 200, headers });
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;
  e.respondWith((async () => {
    const url = new URL(req.url);
    if (url.origin === self.location.origin) {
      const name = url.pathname.slice(new URL(self.registration.scope).pathname.length);
      const info = (await parts())[name];
      if (info) return serveSplit(req, info, url.href.split("?")[0]);
    }
    const r = await fetch(req);
    if (r.status === 0) return r;
    const h = new Headers(r.headers);
    h.set("Cross-Origin-Embedder-Policy", "require-corp");
    h.set("Cross-Origin-Opener-Policy", "same-origin");
    h.set("Cross-Origin-Resource-Policy", "cross-origin");
    return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
  })());
});
