// Service worker:
// - adds COOP / COEP headers so the page is cross-origin isolated (needed for several CPUs).
//   GitHub Pages cannot set response headers (the same approach as coi-serviceworker).
// - keeps what was fetched of the disk images (*.erofs) in the Cache API, in 1 MiB chunks, so a
//   later visit reads them without the network. build.sh names the images by their content
//   (ros.<hash>.erofs), so a cached chunk never goes stale; caches of other images are deleted.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

const CHUNK = 1 << 20;
const PREFIX = "erofs:";   // one cache per image: "erofs:" + its path

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;
  const url = new URL(req.url);
  const image = req.method === "GET" && url.origin === location.origin && url.pathname.endsWith(".erofs");
  const range = image && /^bytes=(\d+)-(\d+)$/.exec(req.headers.get("range") ?? "");
  e.respondWith((async () => {
    let r;
    if (range) {
      try { r = await readImage(url.pathname, Number(range[1]), Number(range[2]) + 1, req); }
      catch (err) { console.warn("[sw]", url.pathname, err); }
    }
    return isolate(r ?? await fetch(req));
  })());
});

function isolate(r) {
  if (r.status === 0) return r;
  const h = new Headers(r.headers);
  h.set("Cross-Origin-Embedder-Policy", "require-corp");
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Cross-Origin-Resource-Policy", "cross-origin");
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
}

// Bytes [start, end) of an image: the cached chunks, and the rest from the network, as one 206
// response that streams. The chunks that come from the network are cached as they arrive.
async function readImage(path, start, end, req) {
  const cache = await openCache(path);
  const first = Math.floor(start / CHUNK), last = Math.floor((end - 1) / CHUNK);
  const cached = [];
  for (let i = first; i <= last; i++) cached.push(await cache.match(chunkKey(path, i)));
  let size = Number(cached.find(Boolean)?.headers.get("x-image-size"));
  // The chunks from the first missing one to the last missing one come from the network, in one request
  const miss = cached.map((c, i) => c ? -1 : first + i).filter((i) => i >= 0);
  let net = null;
  if (miss.length) {
    const from = miss[0] * CHUNK, to = (miss.at(-1) + 1) * CHUNK;   // the server stops at the image's end
    const r = await fetch(req.url, { headers: { range: `bytes=${from}-${to - 1}` }, cache: "no-store" });
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get("content-range") ?? "");
    if (r.status !== 206 || !m || Number(m[1]) !== from || !r.body) { r.body?.cancel(); return null; }
    size = Number(m[3]);
    net = { reader: r.body.getReader(), buf: new Uint8Array(0) };
  }
  end = Math.min(end, size);
  if (!(start < end)) return null;
  // Exactly n bytes of the network response (fewer only at its end)
  const take = async (n) => {
    const out = new Uint8Array(n);
    let k = 0;
    while (k < n) {
      if (!net.buf.length) {
        const { done, value } = await net.reader.read();
        if (done) break;
        net.buf = value;
      }
      const m = Math.min(n - k, net.buf.length);
      out.set(net.buf.subarray(0, m), k);
      net.buf = net.buf.subarray(m);
      k += m;
    }
    return out.subarray(0, k);
  };
  let i = first;
  const body = new ReadableStream({
    async pull(controller) {
      if (i > last) { net?.reader.cancel().catch(() => {}); controller.close(); return; }
      const lo = i * CHUNK, hi = Math.min((i + 1) * CHUNK, size);
      let bytes;
      if (net && i >= miss[0] && i <= miss.at(-1)) {
        bytes = await take(hi - lo);
        if (bytes.length !== hi - lo) { controller.error(new Error(`${path}: short read at ${lo}`)); return; }
        cache.put(chunkKey(path, i), new Response(bytes, { headers: { "x-image-size": String(size) } })).catch(() => {});
      } else {
        bytes = new Uint8Array(await cached[i - first].arrayBuffer());
      }
      controller.enqueue(bytes.slice(Math.max(start, lo) - lo, Math.min(end, hi) - lo));
      i++;
    },
    cancel() { net?.reader.cancel().catch(() => {}); },
  });
  return new Response(body, {
    status: 206,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Range": `bytes ${start}-${end - 1}/${size}`,
      "Content-Length": String(end - start),
      "Accept-Ranges": "bytes",
    },
  });
}

const chunkKey = (path, i) => `${path}?chunk=${i}`;

// The image's cache. The first time an image is opened, the caches of the other builds of it
// (the same name before the hash, such as ros.*.erofs) are deleted.
const opened = new Map();
function openCache(path) {
  if (!opened.has(path)) {
    const stem = path.replace(/\.[0-9a-f]+\.erofs$/, ".");
    opened.set(path, caches.keys().then((names) => Promise.all(names
      .filter((n) => n.startsWith(PREFIX + stem) && n !== PREFIX + path)
      .map((n) => caches.delete(n))))
      .catch(() => {})
      .then(() => caches.open(PREFIX + path)));
  }
  return opened.get(path);
}
