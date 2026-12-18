// Add-ons (scripts/addons.txt) joined over ros.erofs at /opt/rosenv. Every add-on's image is attached at
// boot as a disk (read lazily, so one that is never mounted costs next to nothing); those named in the
// URL (?addons=tf,...) are mounted at boot, and the others when they are needed (load()):
//   tf      before the bridge (bridge.js) starts: its tf2_msgs is for /tf in the Sim, 3D and Topics panels
//   teleop  when the Gamepad panel runs teleop_twist_joy, to turn /joy into /cmd_vel
// Each image is mounted at /run/ros/NAME, and /opt/rosenv is a read-only overlay of them over the base
// (/run/ros/base). Loading one mounts a new overlay with it over /opt/rosenv: programs started after
// that see it (a running one keeps the files it had open): an add-on with message types for the
// panels must be mounted before the bridge starts, as a running Python may not find a new module.

// The guest device of disk i of createKernel's `disks` (/dev/wda is the Debian image)
export const disk = (i) => "/dev/wd" + String.fromCharCode("b".charCodeAt(0) + i);

export class Addons {
  // names: the add-ons, in the order of their disks (from /dev/wdc); mounted: those mounted at boot
  constructor(vm, names, mounted) {
    this.vm = vm;
    this.names = names;
    this.mounted = [...mounted];       // in overlay order: the first on top
    this.loading = new Map();          // name -> Promise, for one being mounted or mounted
    for (const n of mounted) this.loading.set(n, Promise.resolve());
    this.queue = Promise.resolve();    // mounts, one at a time
    this.onStatus = () => {};          // (text) => void
  }

  // The shell commands that mount those named in the URL, at boot
  static bootMount(names, mounted) {
    if (!mounted.length) return ["mkdir -p /opt/rosenv", `mount -t erofs -o ro ${disk(0)} /opt/rosenv`];
    return [
      "mkdir -p /run/ros/base /opt/rosenv",
      `mount -t erofs -o ro ${disk(0)} /run/ros/base`,
      ...mounted.map((a) => `mkdir -p /run/ros/${a} && mount -t erofs -o ro ${disk(names.indexOf(a) + 1)} /run/ros/${a}`),
      `mount -t overlay overlay -o lowerdir=${[...mounted, "base"].map((a) => "/run/ros/" + a).join(":")} /opt/rosenv`,
    ];
  }

  // Mount an add-on if it is not mounted; resolves once programs started from then on see it
  load(name) {
    if (!this.names.includes(name)) return Promise.reject(new Error(`no add-on ${name}`));
    let p = this.loading.get(name);
    if (p) return p;
    p = this.queue = this.queue.then(() => this.mount(name));
    this.loading.set(name, p);
    p.catch(() => this.loading.delete(name));   // (to try again next time)
    return p;
  }

  async mount(name) {
    this.onStatus(`loading the ${name} add-on…`);
    const layers = [name, ...this.mounted, "base"];
    const script = [
      "set -e",
      // the base too has a mount point of its own when it was mounted alone at /opt/rosenv
      `mkdir -p /run/ros/base /run/ros/${name}`,
      `grep -q " /run/ros/base " /proc/mounts || mount -t erofs -o ro ${disk(0)} /run/ros/base`,
      `mount -t erofs -o ro ${disk(this.names.indexOf(name) + 1)} /run/ros/${name}`,
      // over the one before (it stays below, for the programs that still use it)
      `mount -t overlay overlay -o lowerdir=${layers.map((a) => "/run/ros/" + a).join(":")} /opt/rosenv`,
    ].join("\n");
    const r = await this.vm.exec("sh", ["-c", script], { user: "root" });
    if (r.exitCode !== 0) throw new Error(`mounting the ${name} add-on failed: ${r.stderr.trim()}`);
    this.mounted.unshift(name);
    this.onStatus(`loaded the ${name} add-on`);
  }

  // Load an add-on and run a command (a login shell's, for the ROS 2 environment) on pipes, for as
  // long as it is wanted. Returns { stop }; onExit(text) is called if it ends before stop().
  run(name, command, { onExit } = {}) {
    let proc = null, stopped = false;
    (async () => {
      await this.load(name);
      if (stopped) return;
      proc = await this.vm.spawn("bash", ["-lc", "exec " + command], { pty: false });
      if (stopped) { proc.close(); return; }
      let err = "";
      proc.stdout.cancel().catch(() => {});
      proc.stderr.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({
        write: (s) => { err = (err + s).slice(-2000); console.warn(`[${name}]`, s.trimEnd()); },
      })).catch(() => {});
      const end = await proc.ended.catch((e) => e);
      if (!stopped) onExit?.(err.trim().split("\n").at(-1) || `it ended (${JSON.stringify(end)})`);
    })().catch((e) => { if (!stopped) onExit?.(String(e.message ?? e)); });
    return {
      stop: () => {
        stopped = true;
        // SIGINT, as Ctrl+C: ros2 run passes it to the node, which then exits
        if (proc) { try { proc.kill("SIGINT"); } catch {} setTimeout(() => proc.close().catch(() => {}), 3000); }
      },
    };
  }
}
