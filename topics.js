// The Topics panel: the topics in the graph with their types, through the bridge (bridge.js).
// Click a topic to see its latest message, as `ros2 topic echo` would print it.
import { makePanel } from "./panels.js";

const ECHO_RATE = 5;      // messages a second drawn while a topic is open
const ARRAY_SHOWN = 16;   // the items of an array shown; the rest are counted

// A message as a tree of nested <div>s: "name: value" lines, indented. Each value's <span> has the
// field's path (/linear/x, /ranges/3) in data-path, and the class "num" when it is a number.
export function renderMessage(value, path = "") {
  const frag = document.createDocumentFragment();
  const line = (key, v, p) => {
    const row = document.createElement("div");
    row.append(key === null ? "- " : `${key}: `);
    if (v !== null && typeof v === "object") {
      if (Array.isArray(v) && v.length === 0) { row.append("[]"); frag.append(row); return; }
      frag.append(row);
      const sub = document.createElement("div");
      sub.className = "sub";
      sub.append(renderMessage(v, p));
      frag.append(sub);
      return;
    }
    const span = document.createElement("span");
    span.dataset.path = p;
    if (typeof v === "number") span.className = "num";
    span.textContent = v === null ? "null" : typeof v === "string" ? JSON.stringify(v) : String(v);
    row.append(span);
    frag.append(row);
  };
  if (Array.isArray(value)) {
    value.slice(0, ARRAY_SHOWN).forEach((v, i) => line(null, v, `${path}/${i}`));
    if (value.length > ARRAY_SHOWN) {
      const more = document.createElement("div");
      more.className = "more";
      more.textContent = `… ${value.length - ARRAY_SHOWN} more (${value.length} in all)`;
      frag.append(more);
    }
  } else {
    for (const [k, v] of Object.entries(value)) line(k, v, `${path}/${k}`);
  }
  return frag;
}

let open = null;   // the panel, if it is open

// Open the Topics panel (or close it if it is open). onField(topic, path), if given, is called when
// a number in a message is clicked.
export function toggleTopics(bridge, container, { onField } = {}) {
  if (open) { open.close(); return; }
  const echoes = new Map();   // topic -> its open message view
  let timer = 0;
  const close = () => {
    clearTimeout(timer);
    for (const e of echoes.values()) e.stop();
    view.panel.remove();
    open = null;
  };
  const view = makePanel(container, close);
  const me = open = { close };   // (open is another panel's once this one is closed and Topics opened again)
  view.setTitle("Topics");
  view.setInfo("starting the bridge…");
  const list = document.createElement("div");
  list.className = "body topics";
  view.panel.append(list);
  const rows = new Map();     // topic -> its row

  function toggleEcho(name, row) {
    const e = echoes.get(name);
    if (e) { e.stop(); e.box.remove(); echoes.delete(name); row.classList.remove("open"); return; }
    const box = document.createElement("div");
    box.className = "echo";
    box.textContent = "waiting for a message…";
    row.after(box);
    row.classList.add("open");
    const stop = bridge.subscribe(name, (msg) => {
      box.replaceChildren(renderMessage(msg));
    }, { rate: ECHO_RATE, onError: (err) => { box.textContent = err; } });
    if (onField) box.addEventListener("click", (ev) => {
      const span = ev.target.closest("span.num");
      if (span) onField(name, span.dataset.path);
    });
    echoes.set(name, { box, stop });
  }

  async function refresh(start = false) {
    try {
      const topics = await bridge.topics({ start });
      if (open !== me) return;
      view.setInfo(`${topics.length} topics`);
      const seen = new Set();
      let prev = null;
      for (const [name, types] of topics) {
        seen.add(name);
        let row = rows.get(name);
        if (!row) {
          row = document.createElement("div");
          row.className = "topic";
          row.innerHTML = '<span class="name"></span> <span class="type"></span>';
          row.querySelector(".name").textContent = name;
          row.addEventListener("click", () => toggleEcho(name, row));
          rows.set(name, row);
        }
        row.querySelector(".type").textContent = types.join(", ");
        // keep the list sorted, with each open message view under its topic
        const anchor = prev ? (echoes.get(prev)?.box ?? rows.get(prev)) : null;
        if (anchor ? anchor.nextSibling !== row : list.firstChild !== row) {
          if (anchor) anchor.after(row); else list.prepend(row);
          echoes.get(name) && row.after(echoes.get(name).box);
        }
        prev = name;
      }
      for (const [name, row] of rows) {
        if (seen.has(name)) continue;
        // a topic that went away: its message view stays open, in case it comes back
        if (!echoes.has(name)) { row.remove(); rows.delete(name); }
      }
    } catch (e) {
      view.setInfo(String(e.message ?? e));
    }
    if (open === me) timer = setTimeout(refresh, 2000);
  }
  refresh(true);
}
