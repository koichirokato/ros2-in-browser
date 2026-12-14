// Image panels: guest/show_image sends a sensor_msgs/Image topic's frames over vsock (port 5100),
// and each connection gets a panel over the terminals that draws them on a canvas.
// The connection starts with "SHW1", topic length (u8), topic; each frame is
// "IMG1", width, height, step, data length (u32 LE), encoding length (u8), encoding, then the data.

export const IMAGE_PORT = 5100;

// Reads exact byte counts from a stream
class Reader {
  constructor(stream) { this.r = stream.getReader(); this.chunks = []; this.size = 0; }
  async read(n) {
    while (this.size < n) {
      const { value, done } = await this.r.read();
      if (done) return null;
      this.chunks.push(value);
      this.size += value.length;
    }
    const out = new Uint8Array(n);
    let off = 0;
    while (off < n) {
      const c = this.chunks[0], take = Math.min(c.length, n - off);
      out.set(c.subarray(0, take), off);
      off += take;
      if (take === c.length) this.chunks.shift(); else this.chunks[0] = c.subarray(take);
    }
    this.size -= n;
    return out;
  }
}

const ascii = (b) => String.fromCharCode(...b);

// Writes one frame into an RGBA ImageData; false for an encoding it cannot draw
function toRgba(f, img) {
  const { width: w, height: h, step, data, encoding } = f;
  const o = img.data;
  const px = { rgb8: [3, 0, 1, 2], bgr8: [3, 2, 1, 0], rgba8: [4, 0, 1, 2], bgra8: [4, 2, 1, 0] }[encoding];
  for (let y = 0; y < h; y++) {
    let s = y * step, d = y * w * 4;
    if (px) {
      const [n, r, g, b] = px;
      for (let x = 0; x < w; x++, s += n, d += 4) { o[d] = data[s + r]; o[d + 1] = data[s + g]; o[d + 2] = data[s + b]; o[d + 3] = 255; }
    } else if (encoding === "mono8" || encoding === "8UC1") {
      for (let x = 0; x < w; x++, s++, d += 4) { o[d] = o[d + 1] = o[d + 2] = data[s]; o[d + 3] = 255; }
    } else if (encoding === "yuv422_yuy2" || encoding === "yuyv") {
      // Y0 U Y1 V: two pixels per four bytes (BT.601)
      for (let x = 0; x < w; x += 2, s += 4, d += 8) {
        const u = data[s + 1] - 128, v = data[s + 3] - 128;
        const ru = 1.402 * v, gu = -0.344 * u - 0.714 * v, bu = 1.772 * u;
        for (const [yy, dd] of [[data[s], d], [data[s + 2], d + 4]]) {
          o[dd] = yy + ru; o[dd + 1] = yy + gu; o[dd + 2] = yy + bu; o[dd + 3] = 255;   // Uint8ClampedArray clamps
        }
      }
    } else {
      return false;
    }
  }
  return true;
}

function makePanel(container, onClose) {
  const panel = document.createElement("div");
  panel.className = "view";
  panel.innerHTML = '<div class="bar"><span class="title"></span><span class="info"></span><button title="Close">×</button></div><canvas></canvas>';
  panel.querySelector("button").addEventListener("click", onClose);
  container.append(panel);
  return {
    panel,
    canvas: panel.querySelector("canvas"),
    setTitle: (t) => { panel.querySelector(".title").textContent = t; },
    setInfo: (t) => { panel.querySelector(".info").textContent = t; },
  };
}

async function show(conn, container) {
  const view = makePanel(container, () => { conn.close(); view.panel.remove(); });
  const rd = new Reader(conn.readable);
  const hello = await rd.read(5);
  if (!hello || ascii(hello.subarray(0, 4)) !== "SHW1") { conn.close(); view.panel.remove(); return; }
  view.setTitle(new TextDecoder().decode(await rd.read(hello[4])));
  view.setInfo("waiting for frames…");
  const ctx = view.canvas.getContext("2d");
  let img = null, latest = null, drawn = 0, frames = 0, t0 = performance.now(), fps = 0;
  // Draw only the newest frame, once per display refresh
  const draw = () => {
    if (!view.panel.isConnected) return;
    if (latest && latest !== drawn) {
      const f = latest;
      if (!img || img.width !== f.width || img.height !== f.height) {
        view.canvas.width = f.width; view.canvas.height = f.height;
        img = ctx.createImageData(f.width, f.height);
      }
      if (toRgba(f, img)) { ctx.putImageData(img, 0, 0); view.setInfo(`${f.width}x${f.height} ${f.encoding} ${fps.toFixed(1)} fps`); }
      else view.setInfo(`cannot draw ${f.encoding}`);
      drawn = f;
    }
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
  for (;;) {
    const head = await rd.read(21);
    if (!head || ascii(head.subarray(0, 4)) !== "IMG1") break;
    const dv = new DataView(head.buffer);
    const [width, height, step, length] = [4, 8, 12, 16].map((o) => dv.getUint32(o, true));
    const encoding = ascii(await rd.read(head[20]) ?? []);
    const data = await rd.read(length);
    if (!data) break;
    latest = { width, height, step, encoding, data };
    frames++;
    const now = performance.now();
    if (now - t0 >= 1000) { fps = frames * 1000 / (now - t0); frames = 0; t0 = now; }
  }
  view.setInfo((view.panel.querySelector(".info").textContent || "") + " (stopped)");
}

// Accept show_image connections for as long as the kernel runs
export async function serveImages(vm, container) {
  const listener = vm.vsock.listen(IMAGE_PORT);
  for (;;) {
    const conn = await listener.accept();
    if (!conn) return;
    show(conn, container).catch((e) => console.error("image view:", e));
  }
}
