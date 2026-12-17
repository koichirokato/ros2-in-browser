// Boot unkernel's Debian and mount the ROS 2 environment (ros.erofs) at /opt/rosenv.
// ros.erofs is RoboStack's ROS 2 Jazzy (linux-aarch64) packed as erofs; only the parts
// that are used are fetched, with HTTP Range requests. Its header (scripts/prefetch-header.py) has
// the files `ros2 run` reads fetched in the background once it is mounted.
// Add-ons (scripts/addons.txt), chosen in the URL (?addons=tf,...), are images of extra packages
// joined over ros.erofs with overlayfs.
// build.sh replaces the images' names with their hashed ones (ros.<hash>.erofs) and fills in ADDONS.
// The browser's camera is the guest's /dev/video0, and show_image (guest/show_image) shows an image
// topic in a panel on the page (viewer.js).
// The panels' buttons (Topics, Gamepad, Sim, Plot, 3D) talk to ROS 2 through guest/browser_bridge (bridge.js).
// The first tab is the guest's console; each new tab is a shell on its own pty (vm.spawn).
// ?wisp=ws://PC:PORT joins ROS 2 on another machine: rmw_zenoh, over a Wisp server there (remoteRos()).
import { createKernel, createCamera } from "./vendor/unkernel/web.mjs";
import { serveImages } from "./viewer.js";
import { Bridge } from "./bridge.js";
import { toggleTopics } from "./topics.js";
import { toggleGamepad } from "./gamepad.js";
import { toggleSim } from "./sim.js";
import { togglePlot, plotField, plotPath } from "./plot.js";
import { toggle3d } from "./view3d.js";

// Add-on name -> its image (build.sh fills this in)
const ADDONS = {};
// The kernel takes 16 disks: the Debian image, ros.erofs and the add-ons
const MAX_ADDONS = 14;

const status = (s) => { document.getElementById("status").textContent = s; console.log("[page]", s); };
const t0 = performance.now();
const elapsed = () => `${((performance.now() - t0) / 1000).toFixed(1)} s`;

// ---- Tabs ----
const nav = document.getElementById("tabs");
const newTabButton = document.getElementById("new-tab");
const terms = document.getElementById("terms");
const tabs = [];
let active = null;

function addTab(title, { closable }) {
  const pane = document.createElement("div");
  pane.className = "pane";
  terms.append(pane);
  const term = new Terminal({ fontSize: 14, scrollback: 5000 });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(pane);
  const button = document.createElement("button");
  button.textContent = title;
  nav.insertBefore(button, newTabButton);
  const tab = { pane, term, fit, button, onClose: null };
  button.addEventListener("click", () => activate(tab));
  if (closable) {
    const x = document.createElement("span");
    x.className = "close";
    x.textContent = "×";
    x.title = "Close tab";
    x.addEventListener("click", (e) => { e.stopPropagation(); closeTab(tab); });
    button.append(x);
  }
  tabs.push(tab);
  activate(tab);
  return tab;
}

function activate(tab) {
  for (const t of tabs) {
    const on = t === tab;
    t.pane.classList.toggle("active", on);
    t.button.classList.toggle("active", on);
  }
  active = tab;
  tab.fit.fit();   // the size may have changed while the tab was hidden
  tab.term.focus();
}

function closeTab(tab) {
  const i = tabs.indexOf(tab);
  if (i < 0) return;
  tabs.splice(i, 1);
  tab.onClose?.();
  tab.term.dispose();
  tab.pane.remove();
  tab.button.remove();
  if (active === tab) activate(tabs[Math.max(0, i - 1)]);
}

// Refit when the terminal area changes size: a window resize, or the header wrapping onto two lines
new ResizeObserver(() => active?.fit.fit()).observe(terms);

// Keys go to `write`; size changes go to `resize`
function connect(term, write, resize) {
  term.onData(write);
  term.onResize(({ cols, rows }) => resize(cols, rows));
}

// ---- ROS 2 on another machine ----
// ?wisp=ws://HOST:PORT names a Wisp server (a WebSocket that carries the guest's TCP), and
// ?zenoh=tcp/HOST:PORT the Zenoh router the guest's ROS 2 connects to (default: HOST of ?wisp=, port 7447).
// Returns null without ?wisp=.
function remoteRos(params) {
  const wisp = params.get("wisp");
  if (!wisp) return null;
  let url;
  try { url = new URL(wisp); } catch { url = null; }
  if (!url || !/^wss?:$/.test(url.protocol)) throw new Error(`?wisp= must be a ws:// or wss:// URL, not ${wisp}`);
  const host = url.hostname.includes(":") && !url.hostname.startsWith("[") ? `[${url.hostname}]` : url.hostname;
  const zenoh = params.get("zenoh") ?? `tcp/${host}:7447`;
  if (!/^(tcp|tls)\/[\w.\-[\]:]+:\d+$/.test(zenoh)) throw new Error(`?zenoh= must be like tcp/192.168.1.10:7447, not ${zenoh}`);
  return { wisp: url.href, zenoh };
}

// ---- Kernel ----
const consoleTab = addTab("Console", { closable: false });

// Several CPUs need shared memory, i.e. a cross-origin isolated page
const isolated = globalThis.crossOriginIsolated === true;
const cpus = isolated ? Math.min(4, Math.max(1, Math.floor((navigator.hardwareConcurrency || 2) / 2))) : 1;

if (globalThis.waitingForServiceWorker) {
  status("Registering the service worker; the page will reload…");
} else try {
  // With the kernel in a worker, disks are passed as specs, not BlockDevice objects.
  // ignoreValidator: GitHub Pages edges disagree on ETags, so check the size only.
  // chunkSize: bytes per Range request; small chunks make the first run wait on many round trips.
  const http = (name) => ({ kind: "http", url: new URL(name, location.href).href, readOnly: true, ignoreValidator: true, chunkSize: 1 << 20 });
  const params = new URLSearchParams(location.search);
  const addons = [...new Set((params.get("addons") ?? "").split(",").map((a) => a.trim()).filter(Boolean))];
  const link = remoteRos(params);
  const unknown = addons.filter((a) => !Object.hasOwn(ADDONS, a));
  if (unknown.length) throw new Error(`no add-on ${unknown.join(", ")} (there are: ${Object.keys(ADDONS).join(", ") || "none"})`);
  if (addons.length > MAX_ADDONS) throw new Error(`at most ${MAX_ADDONS} add-ons at once`);
  if (link) {
    // Open the Wisp server from the page first: if Chrome asks for access to the local network, it asks
    // here (the kernel's worker opens it again), and a server that cannot be reached is said plainly
    status(`Connecting to ${link.wisp}… (if the browser asks for access to devices on your local network, allow it)`);
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(link.wisp);
      ws.onopen = () => { ws.close(); resolve(); };
      ws.onerror = () => reject(new Error(`cannot reach the Wisp server ${link.wisp}`));
    });
  }
  status(`Booting Debian (${cpus} CPU)…`);
  const term = consoleTab.term;
  const vm = await createKernel({
    distro: http("debian.erofs"),
    // /dev/wdb, then the add-ons from /dev/wdc (/dev/wda is the Debian image)
    disks: [http("ros.erofs"), ...addons.map((a) => http(ADDONS[a]))],
    memoryMiB: 2048,
    cpus,
    worker: isolated,
    consoleSize: { cols: term.cols, rows: term.rows },
    onOutput: (b) => term.write(b),
    // The browser's camera as /dev/video0 (V4L2); it is asked for only when a guest program starts streaming
    camera: createCamera(),
    // ?wisp=: the guest's TCP goes out through that Wisp server (a WebSocket), to reach ROS 2 on another machine
    ...(link && { net: { kind: "net", backend: { kind: "wisp", servers: link.wisp } } }),
  });
  globalThis.vm = vm;                   // for debugging
  connect(term, (d) => vm.write(d), (cols, rows) => vm.resize(cols, rows));

  status("Mounting ROS 2…");
  const dev = (i) => "/dev/wd" + String.fromCharCode("b".charCodeAt(0) + i);
  const mount = addons.length ? [
    // each image at /run/ros/NAME, and a read-only overlay of them at /opt/rosenv:
    // the add-ons (the first named on top) over the base
    "mkdir -p /run/ros/base /opt/rosenv",
    `mount -t erofs -o ro ${dev(0)} /run/ros/base`,
    ...addons.map((a, i) => `mkdir -p /run/ros/${a} && mount -t erofs -o ro ${dev(i + 1)} /run/ros/${a}`),
    `mount -t overlay overlay -o lowerdir=${[...addons, "base"].map((a) => "/run/ros/" + a).join(":")} /opt/rosenv`,
  ] : [
    "mkdir -p /opt/rosenv",
    `mount -t erofs -o ro ${dev(0)} /opt/rosenv`,
  ];
  const setup = [
    ...mount,
    // conda's ncurses (clear, tput, …) reads the guest's terminfo, as the image leaves out its own
    // (ros-exclude.txt); it names directories by the first letter in hex (78/xterm), Debian by the letter (x/xterm)
    "for src in /etc/terminfo /lib/terminfo /usr/share/terminfo; do dst=/usr/local/share/terminfo-hex$src; mkdir -p $dst;" +
      " for d in $src/?; do [ ! -d \"$d\" ] || ln -sfn \"$d\" $dst/$(printf %x \"'${d##*/}\"); done; done",
    // new shells source the ROS 2 environment
    "printf '%s\\n' 'export PATH=/opt/rosenv/bin:$PATH ROS_AUTOMATIC_DISCOVERY_RANGE=LOCALHOST'" +
      " 'export TERMINFO_DIRS=/usr/local/share/terminfo-hex/etc/terminfo:/usr/local/share/terminfo-hex/lib/terminfo:/usr/local/share/terminfo-hex/usr/share/terminfo'" +
      " '. /opt/rosenv/setup.bash' > /etc/profile.d/ros.sh",
    "echo '. /etc/profile.d/ros.sh' >> /etc/bash.bashrc",
  ].join(" && ");
  const r = await vm.exec("sh", ["-c", setup], { user: "root" });
  if (r.exitCode !== 0) throw new Error(`mounting ROS 2 failed (${r.exitCode}): ${r.stderr}`);
  // With ?wisp=, every ROS 2 program in the guest (shells, the panels' bridge) uses rmw_zenoh, and a
  // Zenoh router in the guest joins the router on the other machine: the page's nodes and that machine's
  // are one ROS 2 graph, while what goes between the page's own nodes stays in the guest.
  // (The guest has no IPv6, so the router listens on 127.0.0.1 only: rmw_zenoh's nodes connect there.)
  if (link) {
    await vm.exec("sh", ["-c", "echo 'export RMW_IMPLEMENTATION=rmw_zenoh_cpp' >> /etc/profile.d/ros.sh"], { user: "root" });
    const config = `listen/endpoints=["tcp/127.0.0.1:7447"];connect/endpoints=["${link.zenoh}"]`;
    const z = await vm.exec("bash", ["-lc", "ZENOH_CONFIG_OVERRIDE=\"$1\" setsid /opt/rosenv/lib/rmw_zenoh_cpp/rmw_zenohd" +
      " > /tmp/rmw_zenohd.log 2>&1 < /dev/null &", "_", config]);
    if (z.exitCode !== 0) throw new Error(`starting the Zenoh router failed (${z.exitCode}): ${z.stderr}`);
  }
  // The guest's programs for the page: show_image [TOPIC] shows an image topic in a panel (viewer.js),
  // browser_bridge publishes and subscribes for the panels (bridge.js)
  const programs = ["show_image", "browser_bridge"];
  const texts = await Promise.all(programs.map((name) => fetch("guest/" + name).then((r) => r.ok ? r.text() : null, () => null)));
  for (const [i, name] of programs.entries()) {
    const text = texts[i];
    if (text) await vm.exec("sh", ["-c", `cat > /usr/local/bin/${name} && chmod 755 /usr/local/bin/${name}`], { user: "root", input: text });
    else console.warn("[page] could not fetch guest/" + name);
  }
  const views = document.getElementById("views");
  serveImages(vm, views);
  // The bridge starts when a panel first needs it
  const bridge = new Bridge(vm);
  globalThis.bridge = bridge;           // for debugging
  bridge.onStatus = (s) => console.log("[page]", s);
  const tool = (id, open) => {
    const b = document.getElementById(id);
    b.disabled = false;
    b.addEventListener("click", open);
  };
  // a number clicked in Topics is plotted
  tool("open-topics", () => toggleTopics(views, bridge, { onField: (topic, path) => plotField(views, bridge, topic, path) }));
  tool("open-gamepad", () => toggleGamepad(views, bridge));
  tool("open-sim", () => toggleSim(views, bridge));
  tool("open-plot", () => togglePlot(views, bridge));
  tool("open-3d", () => toggle3d(views, bridge));
  // and from a terminal: plot TOPIC/FIELD... (a host command: the guest runs it, the page answers)
  await vm.addCommand("plot", async (c) => {
    const say = async (text) => { const w = c.stderr.getWriter(); await w.write(new TextEncoder().encode(text)); w.releaseLock(); };
    if (!c.args.length) { await say("usage: plot TOPIC/FIELD... (e.g. plot /odom/pose/pose/position/x)\n"); return 2; }
    let failed = 0;
    for (const a of c.args) { const e = await plotPath(views, bridge, a); if (e) { failed = 1; await say(`plot: ${a}: ${e}\n`); } }
    return failed;
  });
  // The shell that is already running sources the ROS 2 environment too
  vm.write(". /etc/profile.d/ros.sh; clear; echo \"ROS_DISTRO=$ROS_DISTRO\"\n");

  // A new tab: a shell on its own pty. The tab closes when the shell exits.
  let shells = 1;
  async function newShell() {
    const tab = addTab(`Shell ${++shells}`, { closable: true });
    const { term } = tab;
    // keys typed while the shell starts are sent once it is up
    const typed = [];
    let pty;
    connect(term, (d) => pty ? pty.write(d) : typed.push(d), (cols, rows) => pty?.resize(cols, rows));
    try {
      pty = await vm.spawn("bash", [], { cols: term.cols, rows: term.rows });
      if (!tabs.includes(tab)) { pty.close(); return; }   // closed while starting
      tab.onClose = () => pty.close();   // term.dispose() in closeTab drops the listeners
      for (const d of typed.splice(0)) pty.write(d);
      pty.output.pipeTo(new WritableStream({ write: (b) => term.write(b) })).catch(() => {});
      pty.ended.finally(() => closeTab(tab));
    } catch (e) {
      term.write(`\r\nCould not open a shell: ${e.message ?? e}\r\n`);
    }
  }
  newTabButton.disabled = false;
  newTabButton.addEventListener("click", newShell);
  addEventListener("keydown", (e) => {
    if (e.altKey && e.code === "KeyT") { e.preventDefault(); if (!e.repeat) newShell(); }
  }, true);

  status(`Ready (${elapsed()}, ${cpus} CPU${addons.length ? ", add-ons: " + addons.join(", ") : ""}${link ? ", ROS 2 over " + link.zenoh : ""})`);
  document.title = "ready: " + document.title;
  term.focus();
} catch (e) {
  status(`Failed: ${e.message ?? e}`);
  console.error(e);
}
