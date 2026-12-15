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
    this.sent = new Set();     // the ids in live that the running program has been sent
    this.onStatus = () => {};  // (text) => void
  }

  // Start the guest program if it is not running; resolves once it is ready
  start() {
    if (this.ready) return this.ready;
    this.onStatus("starting the bridge…");
    const starting = this.ready = (async () => {
      // a login shell, for the ROS 2 environment (/etc/profile.d/ros.sh)
      const proc = await this.vm.spawn("bash", ["-lc", "exec browser_bridge"], { pty: false });
      this.proc = proc;
      this.sent.clear();
      this.writer = proc.stdin.getWriter();
      proc.stderr.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({
        write: (s) => console.warn("[bridge]", s.trimEnd()),
      })).catch(() => {});
      let ready, failed, readyAt = 0;
      const isReady = new Promise((res, rej) => { ready = res; failed = rej; });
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
            if (m.op === "ready") { readyAt = performance.now(); ready(); continue; }
            if (m.op === "error") console.warn("[bridge] error:", m.id, m.error);
            this.handlers.get(m.id)?.(m);
          }
        },
      })).catch(() => {}).finally(() => {
        // it ended: start it again on the next request, with the subscriptions and publishers it had
        if (this.proc !== proc) return;
        this.proc = null;
        this.ready = null;
        failed(new Error("the bridge stopped before it was ready"));
        this.onStatus("the bridge stopped");
        // the requests waiting for a reply (topics()) get none
        for (const [id, h] of this.handlers) if (!this.live.has(id)) h({ op: "error", id, error: "the bridge stopped" });
        // (not again if it stopped soon after it was ready: it would only stop again)
        if (this.live.size && readyAt && performance.now() - readyAt > 10000) this.start().catch(() => {});
      });
      await isReady;
      for (const req of this.live.values()) await this.sendLive(req);
      this.onStatus("bridge ready");
    })();
    starting.catch((e) => { if (this.ready === starting) this.ready = null; this.onStatus(`the bridge could not start: ${e.message ?? e}`); });
    return this.ready;
  }

  async send(req) {
    // JSON has no NaN or infinities: the bridge takes them as strings
    const special = (k, v) => typeof v === "number" && !Number.isFinite(v) ? (Number.isNaN(v) ? "nan" : v > 0 ? "inf" : "-inf") : v;
    await this.writer.write(new TextEncoder().encode(JSON.stringify(req, special) + "\n"));
  }

  // Send a subscription's or publisher's request to the running program, once, unless it was removed
  async sendLive(req) {
    if (!this.live.has(req.id) || this.sent.has(req.id)) return;
    this.sent.add(req.id);
    await this.send(req);
  }

  // Add a subscription or publisher: it is sent now, or by start() once the program is ready, and
  // again after a restart. Resolves once it is sent.
  async addLive(req, handler) {
    this.live.set(req.id, req);
    this.handlers.set(req.id, handler);
    await this.start();
    await this.sendLive(req);
  }

  // Remove one: the program is told only if it was sent it (if not, it never will be)
  removeLive(id, op) {
    this.live.delete(id);
    this.handlers.delete(id);
    if (this.sent.delete(id) && this.proc) this.send({ op, id }).catch(() => {});
  }

  // Calls onMessage(msg, type) for each message on the topic. type (pkg/msg/Type) may be left out:
  // the bridge waits for the topic and takes its type. rate: at most that many messages a second
  // (the newest wins). onError(text) is called if the bridge cannot subscribe. Returns a function that
  // unsubscribes.
  subscribe(topic, onMessage, { type, rate, onError } = {}) {
    const id = this.nextId++;
    this.addLive({ op: "subscribe", id, topic, type, rate }, (m) => m.op === "msg" ? onMessage(m.msg, m.type) : onError?.(m.error))
      .catch((e) => onError?.(String(e.message ?? e)));
    return () => this.removeLive(id, "unsubscribe");
  }

  // A publisher: publish(msg) sends a message given as a plain object (fields left out keep their
  // defaults; a builtin_interfaces/Time given as "now" is the guest's time now; NaN and infinities
  // are kept), close() removes it. In messages that arrive, NaN and infinities are null.
  publisher(topic, type, { onError } = {}) {
    const id = this.nextId++;
    const started = this.addLive({ op: "advertise", id, topic, type }, (m) => onError?.(m.error));
    started.catch((e) => onError?.(String(e.message ?? e)));
    return {
      publish: (msg) => started.then(() => this.sent.has(id) && this.send({ op: "publish", id, msg })).catch(() => {}),
      close: () => this.removeLive(id, "unadvertise"),
    };
  }

  // The topics in the graph and their types: [[name, [type, ...]], ...]
  async topics() {
    const id = this.nextId++;
    const reply = new Promise((resolve, reject) => {
      this.handlers.set(id, (m) => { this.handlers.delete(id); m.op === "topics" ? resolve(m.topics) : reject(new Error(m.error)); });
    });
    try {
      await this.start();
      await this.send({ op: "topics", id });
    } catch (e) {
      this.handlers.delete(id);
      throw e;
    }
    return reply;
  }
}
