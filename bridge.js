// The page's side of guest/browser_bridge: publish and subscribe to ROS 2 topics from JavaScript.
// The bridge is a guest program (rclpy) that the page starts on pipes when a panel first needs it,
// and talks to over its stdin and stdout, one JSON object per line (see guest/browser_bridge).
//
//   const bridge = new Bridge(vm);
//   const stop = bridge.subscribe("/chatter", (msg) => console.log(msg.data));   // the type is looked up
//   const pub = bridge.publisher("/cmd_vel", "geometry_msgs/msg/Twist");
//   pub.publish({ linear: { x: 0.5 } });
//   console.log(await bridge.topics());   // [["/chatter", ["std_msgs/msg/String"]], ...]

export class Bridge {
  constructor(vm) {
    this.vm = vm;
    this.proc = null;          // the guest program, once started
    this.ready = null;         // resolves when it can take requests
    this.up = false;           // whether it is ready and has been sent live's requests
    this.nextId = 1;
    this.live = new Map();     // id -> { req, handler }: a subscription or publisher, sent again after a restart
    this.pending = new Map();  // id -> { resolve, reject }: a request waiting for its reply (topics())
    this.onStatus = () => {};  // (text) => void
    this.beforeStart = async () => {};   // awaited before the program starts (main.js: the tf add-on's mount)
  }

  // Start the guest program if it is not running; resolves once it is ready
  start() {
    if (this.ready) return this.ready;
    this.onStatus("starting the bridge…");
    const starting = this.ready = (async () => {
      await this.beforeStart();
      // a login shell, for the ROS 2 environment (/etc/profile.d/ros.sh)
      const proc = await this.vm.spawn("bash", ["-lc", "exec browser_bridge"], { pty: false });
      this.proc = proc;
      this.writer = proc.stdin.getWriter();
      proc.stderr.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({
        write: (s) => console.warn("[bridge]", s.trimEnd()),
      })).catch(() => {});
      let resolveReady, rejectReady, readyAt = 0;
      const isReady = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
      let partial = [];   // the pieces of a line that has not ended yet
      proc.stdout.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({
        write: (s) => {
          const lines = s.split("\n");
          partial.push(lines.shift());
          if (!lines.length) return;   // (a big message comes in many chunks)
          lines.unshift(partial.join(""));
          partial = [lines.pop()];
          for (const line of lines) {
            if (!line) continue;
            let m;
            try { m = JSON.parse(line); } catch { console.warn("[bridge]", line); continue; }
            if (m.op === "ready") { readyAt = performance.now(); resolveReady(); continue; }
            if (m.op === "error") console.warn("[bridge] error:", m.id, m.error);
            const p = this.pending.get(m.id);
            if (p) { this.pending.delete(m.id); m.op === "error" ? p.reject(new Error(m.error)) : p.resolve(m); }
            else this.live.get(m.id)?.handler(m);
          }
        },
      })).catch(() => {}).finally(() => {
        // it ended: start it again on the next request, with the subscriptions and publishers it had
        if (this.proc !== proc) return;
        this.proc = null;
        this.ready = null;
        this.up = false;
        rejectReady(new Error("the bridge stopped before it was ready"));
        this.onStatus("the bridge stopped");
        for (const p of this.pending.values()) p.reject(new Error("the bridge stopped"));
        this.pending.clear();
        // (not again if it stopped soon after it was ready: it would only stop again)
        if (this.live.size && readyAt && performance.now() - readyAt > 10000) this.start().catch(() => {});
      });
      await isReady;
      // (one added meanwhile is in this loop too: a Map's iteration takes what is added during it)
      for (const { req } of this.live.values()) await this.send(req);
      this.up = true;
      this.onStatus("bridge ready");
    })();
    starting.catch((e) => { if (this.ready === starting) this.ready = null; this.onStatus(`the bridge could not start: ${e.message ?? e}`); });
    return starting;
  }

  async send(req) {
    // JSON has no NaN or infinities: the bridge takes them as strings
    const special = (k, v) => typeof v === "number" && !Number.isFinite(v) ? (Number.isNaN(v) ? "nan" : v > 0 ? "inf" : "-inf") : v;
    await this.writer.write(new TextEncoder().encode(JSON.stringify(req, special) + "\n"));
  }

  // Add a subscription or publisher: it is sent now if the program is up, or by start()
  async addLive(req, handler) {
    this.live.set(req.id, { req, handler });
    await (this.up ? this.send(req) : this.start());
  }

  // Remove one (the program ignores an id that it was never sent)
  removeLive(id, op) {
    if (this.live.delete(id) && this.proc) this.send({ op, id }).catch(() => {});
  }

  // Calls onMessage(msg, type) for each message on the topic. type (pkg/msg/Type) may be left out:
  // the bridge takes the type of the topic's publishers. rate: at most that many messages a second
  // (the newest wins). The QoS follows the publishers' (the bridge waits for one). onError(text) is
  // called if the bridge cannot subscribe. Returns a function that unsubscribes.
  subscribe(topic, onMessage, { type, rate, onError } = {}) {
    const id = this.nextId++;
    this.addLive({ op: "subscribe", id, topic, type, rate }, (m) => m.op === "msg" ? onMessage(m.msg, m.type) : onError?.(m.error))
      .catch((e) => onError?.(String(e.message ?? e)));
    return () => this.removeLive(id, "unsubscribe");
  }

  // A publisher: publish(msg) sends a message given as a plain object (fields left out keep their
  // defaults; a builtin_interfaces/Time given as "now" is the guest's time now; NaN and infinities
  // are kept), close() removes it. Messages published while the bridge starts are dropped.
  // In messages that arrive, NaN and infinities are null.
  publisher(topic, type, { onError } = {}) {
    const id = this.nextId++;
    this.addLive({ op: "advertise", id, topic, type }, (m) => onError?.(m.error))
      .catch((e) => onError?.(String(e.message ?? e)));
    return {
      publish: (msg) => { if (this.up && this.live.has(id)) this.send({ op: "publish", id, msg }).catch(() => {}); },
      close: () => this.removeLive(id, "unadvertise"),
    };
  }

  // The topics in the graph and their types: [[name, [type, ...]], ...]. It does not start the bridge
  // (a panel's refresh would start it again and again if it keeps stopping): start() does.
  async topics() {
    if (!this.ready) throw new Error("the bridge is not running");
    await this.ready;
    const id = this.nextId++;
    const reply = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    try {
      await this.send({ op: "topics", id });
    } catch (e) {
      this.pending.delete(id);
      throw e;
    }
    return (await reply).topics;
  }
}
