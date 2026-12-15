// The Plot panel: numbers in messages over time, as lines, through the bridge (bridge.js).
// Add a field as TOPIC/FIELD/PATH (/odom/pose/pose/position/x; an array's item by its index,
// /scan/ranges/180) in the panel's box, by clicking a number in the Topics panel, or from a terminal
// with `plot TOPIC/FIELD...`. The last WINDOW seconds are drawn, by when the page received them.
// Hover for the values at a time; click the plot to pause it.
import { makePanel } from "./panels.js";

const WINDOW = 20;    // s shown
const RATE = 30;      // messages a second taken from a topic at most
const HEIGHT = 200;   // px
// Series colors in a fixed order (validated for the dark surface, color-vision deficiencies included);
// a series keeps its color while it is shown, and a new one takes the first free slot
const COLORS = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"];
const SURFACE = "#191919", GRID = "#303030", AXIS = "#474747", INK = "#efefef", INK2 = "#9c9c9c";

// The value at a field's path in a message, or undefined
const at = (msg, path) => path.split("/").filter(Boolean).reduce((v, k) => v?.[k], msg);

// Tick values for [lo, hi]: about n of them, on 1, 2 or 5 times a power of ten
function ticks(lo, hi, n = 4) {
  const raw = (hi - lo) / n, p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw);
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return { out, step };
}
const fmt = (v, step = 0) => {
  if (v === null || v === undefined || Number.isNaN(v)) return "–";
  const d = step ? Math.max(0, -Math.floor(Math.log10(step))) : Math.abs(v) >= 100 ? 1 : 3;
  return v.toFixed(Math.min(d, 6));
};

let plot = null;   // the open panel

class Plot {
  constructor(bridge, container) {
    this.bridge = bridge;
    this.series = [];         // { topic, path, color, data: [[t, v]], last, valueEl (its legend's value) }
    this.subs = new Map();    // topic -> unsubscribe
    this.paused = null;       // the time it was paused at
    this.hover = null;        // the time under the pointer
    const view = this.view = makePanel(container, () => this.close());
    view.setTitle("Plot");
    view.panel.insertAdjacentHTML("beforeend", `
      <div class="body plot">
        <form><input placeholder="/topic/field, e.g. /odom/twist/twist/linear/x" spellcheck="false"><button>Add</button></form>
        <div class="legend"></div>
        <div class="area"><canvas></canvas><div class="tip" hidden></div></div>
      </div>`);
    this.legend = view.panel.querySelector(".legend");
    this.canvas = view.panel.querySelector("canvas");
    this.tip = view.panel.querySelector(".tip");
    const input = view.panel.querySelector("input");
    view.panel.querySelector("form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const err = await this.addPath(input.value.trim());
      if (err) view.setInfo(err); else input.value = "";
    });
    this.canvas.addEventListener("pointermove", (e) => {
      const r = this.canvas.getBoundingClientRect();
      this.hover = (e.clientX - r.left) / r.width;
    });
    this.canvas.addEventListener("pointerleave", () => { this.hover = null; });
    this.canvas.addEventListener("click", () => { this.paused = this.paused === null ? performance.now() / 1000 : null; });
    this.update();
    const loop = () => { if (plot === this) { this.draw(); this.raf = requestAnimationFrame(loop); } };
    this.raf = requestAnimationFrame(loop);
  }

  close() {
    cancelAnimationFrame(this.raf);
    for (const stop of this.subs.values()) stop();
    this.view.panel.remove();
    plot = null;
  }

  // "/odom/pose/pose/position/x" (or with dots: /odom/pose.pose.position.x): the longest prefix that
  // is a topic in the graph is the topic. Returns an error to show, or nothing.
  async addPath(text) {
    if (!text) return "name a topic and a field";
    const full = "/" + text.replace(/^\/+/, "");
    const topics = (await this.bridge.topics()).map(([name]) => name).sort((a, b) => b.length - a.length);
    const topic = topics.find((t) => full.startsWith(t + "/"));
    if (!topic) return `no topic in ${full} (is it published?)`;
    return this.add(topic, full.slice(topic.length).replaceAll(".", "/"));
  }

  add(topic, path) {
    if (this.series.some((s) => s.topic === topic && s.path === path)) return;
    const free = COLORS.find((c) => !this.series.some((s) => s.color === c));
    if (!free) return `at most ${COLORS.length} lines`;
    this.series.push({ topic, path, color: free, data: [], last: null });
    if (!this.subs.has(topic)) {
      this.subs.set(topic, this.bridge.subscribe(topic, (msg) => {
        const t = performance.now() / 1000;
        for (const s of this.series) {
          if (s.topic !== topic) continue;
          const v = at(msg, s.path);
          s.last = v;
          if (typeof v === "number" || v === null) s.data.push([t, v]);   // null: NaN or infinite, a gap
          else if (typeof v === "boolean") s.data.push([t, +v]);
          while (s.data.length && s.data[0][0] < t - WINDOW * 2) s.data.shift();
        }
      }, { rate: RATE, onError: (e) => this.view.setInfo(e) }));
    }
    this.update();
  }

  remove(s) {
    this.series.splice(this.series.indexOf(s), 1);
    if (!this.series.some((o) => o.topic === s.topic)) { this.subs.get(s.topic)(); this.subs.delete(s.topic); }
    this.update();
  }

  // The legend: a swatch, the name and the latest value of each line, and × to remove it
  update() {
    this.legend.replaceChildren(...this.series.map((s) => {
      const item = document.createElement("span");
      item.className = "item";
      item.innerHTML = '<i></i><span class="name"></span> <span class="value"></span><button title="Remove">×</button>';
      item.querySelector("i").style.background = s.color;
      item.querySelector(".name").textContent = s.topic + s.path;
      item.querySelector("button").addEventListener("click", () => this.remove(s));
      s.valueEl = item.querySelector(".value");
      return item;
    }));
    this.view.setInfo(this.series.length ? "" : "add a field: type it, or click a number in Topics");
  }

  draw() {
    const c = this.canvas, dpr = devicePixelRatio || 1;
    const w = c.clientWidth, h = HEIGHT;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); c.style.height = h + "px"; }
    const ctx = c.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = SURFACE;
    ctx.fillRect(0, 0, w, h);
    const now = this.paused ?? performance.now() / 1000, t0 = now - WINDOW;
    for (const s of this.series) if (s.valueEl) s.valueEl.textContent = typeof s.last === "number" ? fmt(s.last) : s.last === null ? "–" : s.last === undefined ? "(no such field)" : "(not a number)";
    // the range of what is shown
    let lo = Infinity, hi = -Infinity;
    for (const s of this.series) for (const [t, v] of s.data) if (t >= t0 && v !== null) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    if (lo === Infinity) { lo = -1; hi = 1; }
    if (hi - lo < 1e-9) { const m = Math.max(Math.abs(lo) * 0.1, 0.5); lo -= m; hi += m; }
    const pad = (hi - lo) * 0.08;
    lo -= pad; hi += pad;
    const { out: yt, step } = ticks(lo, hi);
    ctx.font = "11px system-ui, sans-serif";
    const left = Math.max(...yt.map((v) => ctx.measureText(fmt(v, step)).width)) + 10, right = 8, top = 6, bottom = 20;
    const X = (t) => left + (t - t0) / WINDOW * (w - left - right), Y = (v) => top + (hi - v) / (hi - lo) * (h - top - bottom);
    // grid and axes
    ctx.lineWidth = 1;
    ctx.textBaseline = "middle"; ctx.textAlign = "right"; ctx.fillStyle = INK2;
    for (const v of yt) {
      ctx.strokeStyle = v === 0 ? AXIS : GRID;
      ctx.beginPath(); ctx.moveTo(left, Math.round(Y(v)) + 0.5); ctx.lineTo(w - right, Math.round(Y(v)) + 0.5); ctx.stroke();
      ctx.fillText(fmt(v, step), left - 6, Y(v));
    }
    ctx.textAlign = "center"; ctx.textBaseline = "top";
    for (let s = 0; s <= WINDOW; s += 5) ctx.fillText(s === 0 ? (this.paused ? "paused" : "now") : `-${s} s`, Math.min(X(now - s), w - right - 14), h - bottom + 5);
    ctx.strokeStyle = AXIS;
    ctx.beginPath(); ctx.moveTo(left, h - bottom + 0.5); ctx.lineTo(w - right, h - bottom + 0.5); ctx.stroke();
    // the lines, with gaps where a value was not a finite number
    ctx.save();
    ctx.beginPath(); ctx.rect(left, 0, w - left - right, h); ctx.clip();
    ctx.lineWidth = 2; ctx.lineJoin = "round"; ctx.lineCap = "round";
    for (const s of this.series) {
      ctx.strokeStyle = s.color;
      ctx.beginPath();
      let pen = false;
      for (const [t, v] of s.data) {
        if (t < t0 - 1 || t > now) continue;
        if (v === null) { pen = false; continue; }
        if (pen) ctx.lineTo(X(t), Y(v)); else { ctx.moveTo(X(t), Y(v)); pen = true; }
      }
      ctx.stroke();
    }
    ctx.restore();
    // the crosshair, and the values at that time
    if (this.hover !== null && this.series.length) {
      const t = t0 + (this.hover * w - left) / (w - left - right) * WINDOW;
      if (t >= t0 && t <= now) {
        ctx.strokeStyle = INK2; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(Math.round(X(t)) + 0.5, top); ctx.lineTo(Math.round(X(t)) + 0.5, h - bottom); ctx.stroke();
        const rows = this.series.map((s) => {
          let best = null;
          for (const p of s.data) if (best === null || Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
          if (best && best[1] !== null) {
            ctx.fillStyle = s.color; ctx.strokeStyle = SURFACE; ctx.lineWidth = 2;
            ctx.beginPath(); ctx.arc(X(best[0]), Y(best[1]), 4, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
          }
          return [s, best ? fmt(best[1]) : "–"];
        });
        this.tip.hidden = false;
        this.tip.replaceChildren(...[`${(t - now).toFixed(1)} s`, ...rows].map((r) => {
          const d = document.createElement("div");
          if (typeof r === "string") { d.className = "time"; d.textContent = r; return d; }
          d.innerHTML = '<i></i><span></span>';
          d.querySelector("i").style.background = r[0].color;
          d.querySelector("span").textContent = `${r[0].topic}${r[0].path}  ${r[1]}`;
          return d;
        }));
        const x = X(t);
        this.tip.style.left = (x > w / 2 ? x - this.tip.offsetWidth - 10 : x + 10) + "px";
        return;
      }
    }
    this.tip.hidden = true;
  }
}

// Open the Plot panel, or close it if it is open
export function togglePlot(bridge, container) {
  if (plot) plot.close(); else plot = new Plot(bridge, container);
}

// Plot a field: the panel opens if it is closed. Returns an error to show, or nothing.
export function plotField(bridge, container, topic, path) {
  plot ??= new Plot(bridge, container);
  return plot.add(topic, path);
}

// The same for TOPIC/FIELD/PATH, which names both (see Plot.addPath)
export async function plotPath(bridge, container, text) {
  plot ??= new Plot(bridge, container);
  return plot.addPath(text);
}
