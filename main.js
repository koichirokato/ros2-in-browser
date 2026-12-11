// Boot unkernel's Debian and mount the ROS 2 environment (ros.erofs) at /opt/rosenv.
// ros.erofs is RoboStack's ROS 2 Jazzy (linux-aarch64) packed as erofs; only the parts
// that are used are fetched, with HTTP Range requests.
import { createKernel } from "./vendor/unkernel/web.mjs";

const status = (s) => { document.getElementById("status").textContent = s; console.log("[page]", s); };
const t0 = performance.now();
const elapsed = () => `${((performance.now() - t0) / 1000).toFixed(1)} s`;

const term = new Terminal({ fontSize: 14, convertEol: false, scrollback: 5000 });
const fit = new FitAddon.FitAddon();
term.loadAddon(fit);
term.open(document.getElementById("term"));
fit.fit();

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
  status(`Booting Debian (${cpus} CPU)…`);
  const vm = await createKernel({
    distro: http("debian.erofs"),
    disks: [http("ros.erofs")],         // /dev/wdb (/dev/wda is the Debian image)
    memoryMiB: 2048,
    cpus,
    worker: isolated,
    consoleSize: { cols: term.cols, rows: term.rows },
    onOutput: (b) => term.write(b),
  });
  globalThis.vm = vm;                   // for debugging
  term.onData((d) => vm.write(d));
  term.onResize(({ cols, rows }) => vm.resize(cols, rows));
  addEventListener("resize", () => fit.fit());

  status("Mounting ROS 2…");
  const setup = [
    "mkdir -p /opt/rosenv",
    "mount -t erofs -o ro /dev/wdb /opt/rosenv",
    // new shells source the ROS 2 environment
    "printf '%s\\n' 'export PATH=/opt/rosenv/bin:$PATH ROS_AUTOMATIC_DISCOVERY_RANGE=LOCALHOST' '. /opt/rosenv/setup.bash' > /etc/profile.d/ros.sh",
    "echo '. /etc/profile.d/ros.sh' >> /etc/bash.bashrc",
  ].join(" && ");
  const r = await vm.exec("sh", ["-c", setup], { user: "root" });
  if (r.exitCode !== 0) throw new Error(`mounting ROS 2 failed (${r.exitCode}): ${r.stderr}`);
  // and so does the shell that is already running
  vm.write(". /etc/profile.d/ros.sh; clear; echo \"ROS_DISTRO=$ROS_DISTRO\"\n");
  status(`Ready (${elapsed()}, ${cpus} CPU)`);
  document.title = "ready: " + document.title;
  term.focus();
} catch (e) {
  status(`Failed: ${e.message ?? e}`);
  console.error(e);
}
