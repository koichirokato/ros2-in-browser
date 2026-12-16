// Boot unkernel's Debian and mount the ROS 2 environment (ros.erofs) at /opt/rosenv.
// ros.erofs is RoboStack's ROS 2 Jazzy (linux-aarch64) packed as erofs; only the parts
// that are used are fetched, with HTTP Range requests. Its header (scripts/prefetch-header.py) has
// the files `ros2 run` reads fetched in the background once it is mounted.
// Add-ons (scripts/addons.txt) are images of extra packages joined over ros.erofs with overlayfs:
// those named in the URL (?addons=tf,...) at boot, the others when a panel needs one (addons.js).
// build.sh replaces the images' names with their hashed ones (ros.<hash>.erofs) and fills in ADDONS.
// The browser's camera is the guest's /dev/video0, and show_image (guest/show_image) shows an image
// topic in a panel on the page (viewer.js).
// The panels' buttons (Topics, Gamepad, Sim, Plot, 3D) talk to ROS 2 through guest/browser_bridge (bridge.js).
// The first tab is the guest's console; each new tab is a shell on its own pty (vm.spawn).
import { createKernel, createCamera } from "./vendor/unkernel/web.mjs";
import { serveImages } from "./viewer.js";
import { Bridge } from "./bridge.js";
import { Addons } from "./addons.js";
import { toggleTopics } from "./topics.js";
import { toggleGamepad } from "./gamepad.js";
import { toggleSim } from "./sim.js";
import { togglePlot, plotField, plotPath } from "./plot.js";
import { toggle3d } from "./view3d.js";

// Add-on name -> its image (build.sh fills this in)
const ADDONS = {};
// The kernel takes 16 disks: the Debian image, ros.erofs and the add-ons (all are attached, so that a
// panel can mount one when it needs it)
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
  const http = (name, chunkSize = 1 << 20) => ({ kind: "http", url: new URL(name, location.href).href, readOnly: true, ignoreValidator: true, chunkSize });
  const addons = [...new Set((new URLSearchParams(location.search).get("addons") ?? "").split(",").map((a) => a.trim()).filter(Boolean))];
  const unknown = addons.filter((a) => !Object.hasOwn(ADDONS, a));
  if (unknown.length) throw new Error(`no add-on ${unknown.join(", ")} (there are: ${Object.keys(ADDONS).join(", ") || "none"})`);
  const names = Object.keys(ADDONS);
  if (names.length > MAX_ADDONS) throw new Error(`at most ${MAX_ADDONS} add-ons (there are ${names.length})`);
  status(`Booting Debian (${cpus} CPU)…`);
  const term = consoleTab.term;
  const vm = await createKernel({
    distro: http("debian.erofs"),
    // /dev/wdb, then every add-on from /dev/wdc (/dev/wda is the Debian image)
    // (the kernel reads the start of each disk at boot, for partitions: smaller chunks for the add-ons
    // not named keep that at 512 KiB each)
    disks: [http("ros.erofs"), ...names.map((a) => http(ADDONS[a], addons.includes(a) ? 1 << 20 : 1 << 18))],
    memoryMiB: 2048,
    cpus,
    worker: isolated,
    consoleSize: { cols: term.cols, rows: term.rows },
    onOutput: (b) => term.write(b),
    // The browser's camera as /dev/video0 (V4L2); it is asked for only when a guest program starts streaming
    camera: createCamera(),
  });
  globalThis.vm = vm;                   // for debugging
  connect(term, (d) => vm.write(d), (cols, rows) => vm.resize(cols, rows));

  status("Mounting ROS 2…");
  // each image at /run/ros/NAME, and a read-only overlay of them at /opt/rosenv: the add-ons (the
  // first named on top) over the base; or, with none, ros.erofs alone at /opt/rosenv
  const mount = Addons.bootMount(names, addons);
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
  // the add-ons not named in the URL are mounted when a panel needs one
  const extra = new Addons(vm, names, addons);
  globalThis.addons = extra;            // for debugging
  extra.onStatus = (s) => console.log("[page]", s);
  // tf2_msgs (/tf in the Sim, 3D and Topics panels) is in the tf add-on: mounted before the bridge starts
  if (Object.hasOwn(ADDONS, "tf")) bridge.beforeStart = () => extra.load("tf").catch((e) => console.warn("[page]", e));
  const tool = (id, open) => {
    const b = document.getElementById(id);
    b.disabled = false;
    b.addEventListener("click", open);
  };
  // a number clicked in Topics is plotted
  tool("open-topics", () => toggleTopics(views, bridge, { onField: (topic, path) => plotField(views, bridge, topic, path) }));
  // the Gamepad runs teleop_twist_joy (the teleop add-on)
  tool("open-gamepad", () => toggleGamepad(views, bridge, Object.hasOwn(ADDONS, "teleop") ? extra : null));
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

  status(`Ready (${elapsed()}, ${cpus} CPU${addons.length ? ", add-ons: " + addons.join(", ") : ""})`);
  document.title = "ready: " + document.title;
  term.focus();
} catch (e) {
  status(`Failed: ${e.message ?? e}`);
  console.error(e);
}
