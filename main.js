// Boot unkernel's Debian and mount the ROS 2 environment at /opt/rosenv.
// ros.erofs is RoboStack's ROS 2 Jazzy (linux-aarch64) packed as erofs, and ros-extra.erofs the
// extra packages (v4l2_camera), joined over it with overlayfs; only the parts that are used are
// fetched, with HTTP Range requests.
// The first tab is the guest's console; each new tab is a shell on its own pty (vm.spawn).
import { createKernel, createCamera } from "./vendor/unkernel/web.mjs";
import { serveImages } from "./viewer.js";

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
  const http = (name) => ({ kind: "http", url: new URL(name, location.href).href, readOnly: true, ignoreValidator: true, chunkSize: 1 << 20 });
  // ros-extra.erofs is left out of builds without extra packages
  const extra = await fetch("ros-extra.erofs", { method: "HEAD" }).then((r) => r.ok, () => false);
  status(`Booting Debian (${cpus} CPU)…`);
  const term = consoleTab.term;
  const vm = await createKernel({
    distro: http("debian.erofs"),
    // /dev/wdb and /dev/wdc (/dev/wda is the Debian image)
    disks: extra ? [http("ros.erofs"), http("ros-extra.erofs")] : [http("ros.erofs")],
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
  const mount = extra ? [
    "mkdir -p /run/ros/base /run/ros/extra /opt/rosenv",
    "mount -t erofs -o ro /dev/wdb /run/ros/base",
    "mount -t erofs -o ro /dev/wdc /run/ros/extra",
    // read-only overlay: the extra packages over the base ones
    "mount -t overlay overlay -o lowerdir=/run/ros/extra:/run/ros/base /opt/rosenv",
  ] : [
    "mkdir -p /opt/rosenv",
    "mount -t erofs -o ro /dev/wdb /opt/rosenv",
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
  // show_image TOPIC shows an image topic in a panel on the page (viewer.js)
  const showImage = await fetch("guest/show_image").then((r) => r.text());
  await vm.exec("sh", ["-c", "cat > /usr/local/bin/show_image && chmod 755 /usr/local/bin/show_image"], { user: "root", input: showImage });
  serveImages(vm, document.getElementById("views"));
  // and so does the shell that is already running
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

  status(`Ready (${elapsed()}, ${cpus} CPU)`);
  document.title = "ready: " + document.title;
  term.focus();
} catch (e) {
  status(`Failed: ${e.message ?? e}`);
  console.error(e);
}
