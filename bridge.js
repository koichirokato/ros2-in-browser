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
    this.nextId = 1;
    this.handlers = new Map(); // id -> (reply) => void
    this.live = new Map();     // id -> the request that made a subscription or publisher, sent again after a restart
    this.onStatus = () => {};  // (text) => void
  }

  // Start the guest program if it is not running; resolves once it is ready
  start() {
    if (this.ready) return this.ready;
    this.onStatus("starting the bridge…");
    this.startedAt = performance.now();
    this.ready = (async () => {
      // a login shell, for the ROS 2 environment (/etc/profile.d/ros.sh)
      const proc = await this.vm.spawn("bash", ["-lc", "exec browser_bridge"], { pty: false });
      this.proc = proc;
      this.writer = proc.stdin.getWriter();
      proc.stderr.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({
        write: (s) => console.warn("[bridge]", s.trimEnd()),
      })).catch(() => {});
      let ready;
      const isReady = new Promise((r) => { ready = r; });
      let buf = "";
      proc.stdout.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({
        write: (s) => {
          buf += s;
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (!line) continue;
            let m;
            try { m = JSON.parse(line); } catch { console.warn("[bridge]", line); continue; }
            if (m.op === "ready") ready();
            else if (m.op === "error") { console.warn("[bridge] error:", m.id, m.error); this.handlers.get(m.id)?.(m); }
            else this.handlers.get(m.id)?.(m);
          }
        },
      })).catch(() => {}).finally(() => {
        // it ended: start it again on the next request, with the subscriptions and publishers it had
        if (this.proc !== proc) return;
        this.proc = null;
        this.ready = null;
        this.onStatus("the bridge stopped");
        // (not again if it stopped right after it started: it would only stop again)
        if (this.live.size && performance.now() - this.startedAt > 10000) this.start().catch(() => {});
      });
      await isReady;
      for (const req of this.live.values()) await this.send(req);
      this.onStatus("bridge ready");
    })();
    this.ready.catch((e) => { this.ready = null; this.onStatus(`the bridge could not start: ${e.message ?? e}`); });
    return this.ready;
  }

  async send(req) {
    // JSON has no NaN or infinities: the bridge takes them as strings
    const special = (k, v) => typeof v === "number" && !Number.isFinite(v) ? (Number.isNaN(v) ? "nan" : v > 0 ? "inf" : "-inf") : v;
    await this.writer.write(new TextEncoder().encode(JSON.stringify(req, special) + "\n"));
  }

  async request(req) {
    await this.start();
    await this.send(req);
  }

  // Calls onMessage(msg, type) for each message on the topic. type (pkg/msg/Type) may be left out:
  // the bridge waits for the topic and takes its type. rate: at most that many messages a second
  // (the newest wins). onError(text) is called if the bridge cannot subscribe. Returns a function that
  // unsubscribes.
  subscribe(topic, onMessage, { type, rate, onError } = {}) {
    const id = this.nextId++;
    const req = { op: "subscribe", id, topic, type, rate };
    this.live.set(id, req);
    this.handlers.set(id, (m) => m.op === "msg" ? onMessage(m.msg, m.type) : onError?.(m.error));
    this.request(req).catch((e) => onError?.(String(e.message ?? e)));
    return () => {
      this.live.delete(id);
      this.handlers.delete(id);
      if (this.proc) this.send({ op: "unsubscribe", id }).catch(() => {});
    };
  }

  // A publisher: publish(msg) sends a message given as a plain object (fields left out keep their
  // defaults; a builtin_interfaces/Time given as "now" is the guest's time now; NaN and infinities
  // are kept), close() removes it. In messages that arrive, NaN and infinities are null.
  publisher(topic, type, { onError } = {}) {
    const id = this.nextId++;
    const req = { op: "advertise", id, topic, type };
    this.live.set(id, req);
    this.handlers.set(id, (m) => onError?.(m.error));
    const started = this.request(req);
    started.catch((e) => onError?.(String(e.message ?? e)));
    return {
      publish: (msg) => started.then(() => this.send({ op: "publish", id, msg })).catch(() => {}),
      close: () => {
        this.live.delete(id);
        this.handlers.delete(id);
        if (this.proc) this.send({ op: "unadvertise", id }).catch(() => {});
      },
    };
  }

  // The topics in the graph and their types: [[name, [type, ...]], ...]
  async topics() {
    const id = this.nextId++;
    const reply = new Promise((resolve, reject) => {
      this.handlers.set(id, (m) => { this.handlers.delete(id); m.op === "topics" ? resolve(m.topics) : reject(new Error(m.error)); });
    });
    await this.request({ op: "topics", id });
    return reply;
  }
}
