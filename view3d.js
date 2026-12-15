// The 3D panel: what RViz shows, drawn with three.js (WebGL) on the page, through the bridge (bridge.js).
//   TF          /tf and /tf_static (tf2_msgs/TFMessage, the tf add-on): each frame's axes (x red,
//               y green, z blue) and name, and a line to its parent
//   LaserScan   sensor_msgs/LaserScan topics: the points, in their frame
//   Odometry    nav_msgs/Odometry topics: the path, in their frame
//   Marker      visualization_msgs/Marker and MarkerArray topics: cubes, spheres, cylinders, arrows,
//               lines, points and text
// Everything is drawn in the fixed frame (chosen in the panel; odom, map or the first root by default),
// z up as in ROS. Drag to turn the view, Shift-drag or right-drag to move it, wheel to zoom.
// Topics of those types are found in the graph and shown, each with a box to hide it.
import { makePanel } from "./panels.js";

const HEIGHT = 380;            // px
const PATH_POINTS = 2000;      // per Odometry topic
const SCAN_RATE = 10, ODOM_RATE = 20;
const TYPES = {
  "sensor_msgs/msg/LaserScan": "scan",
  "nav_msgs/msg/Odometry": "odom",
  "visualization_msgs/msg/Marker": "marker",
  "visualization_msgs/msg/MarkerArray": "markers",
};
const COLORS = { scan: 0xf48771, odom: 0x9cdcfe };

let open = null;
let threeModule = null;   // loaded on first open (vendor/three, about 2 MB)

export async function toggle3d(bridge, container) {
  if (open) { open.close(); return; }
  open = { close: () => {} };   // (opening)
  try {
    threeModule ??= await import("./vendor/three/three.module.js");
  } finally {
    open = null;   // (if it failed, a click tries again)
  }
  open = new View3d(threeModule, bridge, container);
}

class View3d {
  constructor(THREE, bridge, container) {
    this.T = THREE;
    this.bridge = bridge;
    this.subs = new Map();      // key (topic, or "tf") -> unsubscribe
    this.layers = new Map();    // topic -> { kind, group, visible, ... }
    this.frames = new Map();    // frame id -> { obj, parent, label, line }
    this.fixed = "";            // the fixed frame chosen ("" for automatic)
    this.errors = new Map();    // "TF" or a topic -> what failed, shown in the info line
    const view = this.view = makePanel(container, () => this.close());
    view.setTitle("3D");
    view.panel.insertAdjacentHTML("beforeend", `
      <div class="body view3d">
        <div class="controls"><label>Fixed frame <select class="fixed"><option value="">(auto)</option></select></label>
          <span class="layers"></span></div>
        <div class="stage"></div>
      </div>`);
    this.select = view.panel.querySelector("select.fixed");
    this.select.addEventListener("change", () => { this.fixed = this.select.value; });
    this.layersEl = view.panel.querySelector(".layers");
    const stage = view.panel.querySelector(".stage");

    // The scene: z up, a grid on the ground (1 m squares), the frames under tfRoot
    const renderer = this.renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(devicePixelRatio || 1);
    renderer.setClearColor(0x191919);
    stage.append(renderer.domElement);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.05, 500);
    this.camera.up.set(0, 0, 1);
    const grid = new THREE.GridHelper(20, 20, 0x555555, 0x333333);
    grid.rotation.x = Math.PI / 2;   // into the xy plane
    this.scene.add(grid);
    this.world = new THREE.Group();          // what is in the fixed frame
    this.world.matrixAutoUpdate = false;
    this.scene.add(this.world);
    this.tfRoot = new THREE.Group();          // the frames as TF has them
    this.world.add(this.tfRoot);
    this.orbit = { target: new THREE.Vector3(0, 0, 0), dist: 7, yaw: -2.2, pitch: 0.8 };
    this.bindOrbit(renderer.domElement);

    // TF; the other topics are found in the graph
    this.subscribeTf();
    this.refresh(true);
    this.timer = setInterval(() => this.refresh(false), 2000);
    const loop = () => { if (open === this) { this.draw(); this.raf = requestAnimationFrame(loop); } };
    this.raf = requestAnimationFrame(loop);
  }

  close() {
    clearInterval(this.timer);
    cancelAnimationFrame(this.raf);
    for (const stop of this.subs.values()) stop();
    this.renderer.dispose();
    this.renderer.forceContextLoss();   // (a browser keeps only a few WebGL contexts)
    this.view.panel.remove();
    open = null;
  }

  // ---- Camera: an orbit around a target ----
  bindOrbit(el) {
    let drag = null;
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    el.addEventListener("pointerdown", (e) => {
      drag = { x: e.clientX, y: e.clientY, pan: e.shiftKey || e.button === 2 };
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      drag.x = e.clientX; drag.y = e.clientY;
      const o = this.orbit;
      if (drag.pan) {
        // move the target in the view's plane
        const s = o.dist * 0.0015;
        const right = new this.T.Vector3(Math.sin(o.yaw), -Math.cos(o.yaw), 0);
        const up = new this.T.Vector3(-Math.cos(o.yaw) * Math.sin(o.pitch), -Math.sin(o.yaw) * Math.sin(o.pitch), Math.cos(o.pitch));
        o.target.addScaledVector(right, dx * s).addScaledVector(up, dy * s);
      } else {
        o.yaw -= dx * 0.008;
        o.pitch = Math.min(1.55, Math.max(-0.2, o.pitch + dy * 0.008));
      }
    });
    const end = () => { drag = null; };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    el.addEventListener("wheel", (e) => {
      e.preventDefault();
      this.orbit.dist = Math.min(200, Math.max(0.3, this.orbit.dist * Math.exp(e.deltaY * 0.001)));
    }, { passive: false });
  }

  // ---- TF ----
  // (every /tf message is taken, without a rate: /tf's publishers each send their own frames, and a
  // rate would keep only the newest message; /tf_static is latched)
  subscribeTf() {
    const take = (m) => { this.errors.delete("TF"); for (const t of m.transforms ?? []) this.setTransform(t); };
    const onError = (e) => this.errors.set("TF", e + (/tf2_msgs/.test(e) ? " (open the page with ?addons=tf)" : ""));
    for (const topic of ["/tf", "/tf_static"]) {
      this.subs.set(topic, this.bridge.subscribe(topic, take, { type: "tf2_msgs/msg/TFMessage", latched: topic === "/tf_static", onError }));
    }
  }

  frame(id) {
    id = id.replace(/^\//, "");
    let f = this.frames.get(id);
    if (f) return f;
    const T = this.T;
    const obj = new T.Group();
    obj.add(new T.AxesHelper(0.5));
    const label = this.textSprite(id, 0.16);
    label.position.set(0.05, 0, 0.15);
    obj.add(label);
    const line = new T.Line(new T.BufferGeometry().setFromPoints([new T.Vector3(), new T.Vector3()]), new T.LineBasicMaterial({ color: 0xd28e05 }));
    line.visible = false;
    line.frustumCulled = false;   // (its points change)
    obj.add(line);
    this.tfRoot.add(obj);
    f = { obj, parent: null, line };
    this.frames.set(id, f);
    this.updateFrameList();
    return f;
  }

  setTransform(t) {
    const parent = this.frame(t.header.frame_id), child = this.frame(t.child_frame_id);
    if (child.parent !== parent) {
      // reparent, unless that would make a loop
      for (let p = parent; p; p = p.parent) if (p === child) return;
      child.parent = parent;
      parent.obj.add(child.obj);
    }
    const tr = t.transform.translation, q = t.transform.rotation;
    child.obj.position.set(tr.x ?? 0, tr.y ?? 0, tr.z ?? 0);
    child.obj.quaternion.set(q.x ?? 0, q.y ?? 0, q.z ?? 0, q.w ?? 1);
    // the line from the child to its parent, in the child's frame
    const back = child.obj.position.clone().negate().applyQuaternion(child.obj.quaternion.clone().invert());
    const pos = child.line.geometry.attributes.position;
    pos.setXYZ(1, back.x, back.y, back.z);
    pos.needsUpdate = true;
    child.line.visible = true;
  }

  updateFrameList() {
    const ids = [...this.frames.keys()].sort();
    const have = [...this.select.options].map((o) => o.value);
    for (const id of ids) if (!have.includes(id)) this.select.append(new Option(id, id));
  }

  // The fixed frame: the one chosen, or odom, map, or the first root
  fixedFrame() {
    if (this.fixed && this.frames.has(this.fixed)) return this.fixed;
    for (const id of ["map", "odom"]) if (this.frames.has(id)) return id;
    for (const [id, f] of this.frames) if (!f.parent) return id;
    return null;
  }

  // ---- Topics ----
  // start: whether to start the bridge if it is not running (not on each refresh: the bridge does not
  // start again by itself if it stopped soon after it started)
  async refresh(start) {
    let topics;
    try { topics = await this.bridge.topics({ start }); } catch { return; }
    if (open !== this) return;
    for (const [name, types] of topics) {
      const kind = types.map((t) => TYPES[t]).find(Boolean);
      if (!kind || this.layers.has(name)) continue;
      this.addLayer(name, kind, types.find((t) => TYPES[t]));
    }
  }

  addLayer(topic, kind, type) {
    const T = this.T;
    const layer = { kind, group: new T.Group(), visible: true, frame: null };
    this.layers.set(topic, layer);
    const onError = (e) => this.errors.set(topic, e);
    // where the layer goes: under its frame's object, once the frame is known
    const place = (frameId) => {
      const id = (frameId || "").replace(/^\//, "");
      if (layer.frame === id) return;
      layer.frame = id;
      (id ? this.frame(id).obj : this.tfRoot).add(layer.group);
    };
    if (kind === "scan") {
      const geo = new T.BufferGeometry();
      const pts = new T.Points(geo, new T.PointsMaterial({ color: COLORS.scan, size: 3, sizeAttenuation: false }));
      pts.frustumCulled = false;   // (its points change)
      layer.group.add(pts);
      this.subs.set(topic, this.bridge.subscribe(topic, (m) => {
        place(m.header?.frame_id);
        const xyz = [];
        m.ranges.forEach((r, i) => {
          if (r === null || r < m.range_min || r > m.range_max) return;
          const a = m.angle_min + i * m.angle_increment;
          xyz.push(r * Math.cos(a), r * Math.sin(a), 0);
        });
        geo.setAttribute("position", new T.Float32BufferAttribute(xyz, 3));
      }, { type, rate: SCAN_RATE, onError }));
    } else if (kind === "odom") {
      const positions = new Float32Array(PATH_POINTS * 3);
      const geo = new T.BufferGeometry();
      geo.setAttribute("position", new T.BufferAttribute(positions, 3));
      geo.setDrawRange(0, 0);
      layer.group.add(new T.Line(geo, new T.LineBasicMaterial({ color: COLORS.odom })));
      let n = 0;
      this.subs.set(topic, this.bridge.subscribe(topic, (m) => {
        place(m.header?.frame_id);
        const p = m.pose?.pose?.position ?? {};
        if (n > 0) {
          const i = (n - 1) * 3;
          if (Math.hypot(positions[i] - p.x, positions[i + 1] - p.y, positions[i + 2] - p.z) < 0.02) return;
        }
        if (n === PATH_POINTS) { positions.copyWithin(0, 3); n--; }
        positions.set([p.x ?? 0, p.y ?? 0, p.z ?? 0], n * 3);
        n++;
        geo.setDrawRange(0, n);
        geo.attributes.position.needsUpdate = true;
        geo.computeBoundingSphere();
      }, { type, rate: ODOM_RATE, onError }));
    } else {
      // markers: each (ns, id) is an object under its own frame
      layer.markers = new Map();
      const take = (mk) => this.marker(layer, mk);
      this.subs.set(topic, this.bridge.subscribe(topic, (m) => {
        if (kind === "markers") (m.markers ?? []).forEach(take); else take(m);
      }, { type, onError }));
      this.tfRoot.add(layer.group);
    }
    // a box to hide it
    const label = document.createElement("label");
    label.innerHTML = '<input type="checkbox" checked> <span></span>';
    label.querySelector("span").textContent = topic;
    label.querySelector("input").addEventListener("change", (e) => { layer.group.visible = e.target.checked; });
    this.layersEl.append(label);
  }

  // A visualization_msgs/Marker: ADD (0) or MODIFY, DELETE (2), DELETEALL (3)
  marker(layer, m) {
    const T = this.T, key = `${m.ns}/${m.id}`;
    const old = layer.markers.get(key);
    const remove = (o) => { o.removeFromParent(); o.traverse((c) => { c.geometry?.dispose(); c.material?.map?.dispose(); c.material?.dispose?.(); }); };
    if (m.action === 3) { for (const o of layer.markers.values()) remove(o); layer.markers.clear(); return; }
    if (old) { remove(old); layer.markers.delete(key); }
    if (m.action === 2) return;
    const c = m.color ?? {}, s = m.scale ?? {};
    const color = new T.Color(c.r ?? 1, c.g ?? 1, c.b ?? 1);
    const mat = new T.MeshBasicMaterial({ color, transparent: (c.a ?? 1) < 1, opacity: c.a ?? 1 });
    const lineMat = new T.LineBasicMaterial({ color, transparent: (c.a ?? 1) < 1, opacity: c.a ?? 1 });
    const pts = (m.points ?? []).map((p) => new T.Vector3(p.x ?? 0, p.y ?? 0, p.z ?? 0));
    let o;
    switch (m.type) {
      case 0: {   // ARROW: along x, scale.x long, scale.y and z its width and height; or, with two
        // points, from the first to the second, scale.x the shaft's diameter, y the head's and z its length
        const two = pts.length === 2;
        const len = two ? pts[0].distanceTo(pts[1]) : s.x || 1;
        const r = (two ? s.x || 0.05 : s.y || 0.1) / 2, headR = (two ? s.y || 0.1 : s.z || 0.2) / 2;
        const headLen = two ? Math.min(s.z || len * 0.23, len) : len * 0.23;
        o = new T.Group();
        const shaft = new T.Mesh(new T.CylinderGeometry(r, r, len - headLen, 16), mat);
        shaft.rotation.z = -Math.PI / 2; shaft.position.x = (len - headLen) / 2;
        const head = new T.Mesh(new T.ConeGeometry(headR, headLen, 16), mat);
        head.rotation.z = -Math.PI / 2; head.position.x = len - headLen / 2;
        o.add(shaft, head);
        if (two && len > 0) {
          o.position.copy(pts[0]);
          o.quaternion.setFromUnitVectors(new T.Vector3(1, 0, 0), pts[1].clone().sub(pts[0]).normalize());
        }
        break;
      }
      case 1: o = new T.Mesh(new T.BoxGeometry(s.x || 1, s.y || 1, s.z || 1), mat); break;            // CUBE
      case 2: o = new T.Mesh(new T.SphereGeometry(0.5, 24, 16), mat); o.scale.set(s.x || 1, s.y || 1, s.z || 1); break;   // SPHERE
      case 3: o = new T.Mesh(new T.CylinderGeometry(0.5, 0.5, 1, 24), mat); o.rotation.x = Math.PI / 2;   // CYLINDER: along z
        o = new T.Group().add(o); o.children[0].scale.set(s.x || 1, s.z || 1, s.y || 1); break;
      case 4: o = new T.Line(new T.BufferGeometry().setFromPoints(pts), lineMat); break;               // LINE_STRIP
      case 5: o = new T.LineSegments(new T.BufferGeometry().setFromPoints(pts), lineMat); break;       // LINE_LIST
      case 6: case 7: case 8: {   // CUBE_LIST, SPHERE_LIST, POINTS: points of scale.x
        const geo = new T.BufferGeometry().setFromPoints(pts);
        if (m.colors?.length === pts.length) geo.setAttribute("color", new T.Float32BufferAttribute(m.colors.flatMap((k) => [k.r, k.g, k.b]), 3));
        o = new T.Points(geo, new T.PointsMaterial({ color: m.colors?.length ? 0xffffff : color, vertexColors: m.colors?.length === pts.length, size: s.x || 0.05 }));
        break;
      }
      case 9: o = this.textSprite(m.text ?? "", s.z || 0.2, `rgb(${255 * (c.r ?? 1)},${255 * (c.g ?? 1)},${255 * (c.b ?? 1)})`); break;   // TEXT_VIEW_FACING
      default: return;   // MESH_RESOURCE, TRIANGLE_LIST: not drawn
    }
    // its pose, in its frame
    const wrap = new T.Group();
    wrap.add(o);
    const p = m.pose?.position ?? {}, q = m.pose?.orientation ?? {};
    wrap.position.set(p.x ?? 0, p.y ?? 0, p.z ?? 0);
    const qq = new T.Quaternion(q.x ?? 0, q.y ?? 0, q.z ?? 0, q.w ?? 1);
    if (qq.lengthSq() > 0) wrap.quaternion.copy(qq.normalize());
    const holder = new T.Group();
    holder.add(wrap);
    const frameId = (m.header?.frame_id || "").replace(/^\//, "");
    (frameId ? this.frame(frameId).obj : this.tfRoot).add(holder);
    holder.visible = layer.group.visible;
    layer.markers.set(key, holder);
  }

  // Text that faces the camera, height h (m)
  textSprite(text, h, color = "#efefef") {
    const T = this.T;
    const c = document.createElement("canvas"), ctx = c.getContext("2d");
    const px = 48;
    ctx.font = `${px}px system-ui, sans-serif`;
    c.width = Math.ceil(ctx.measureText(text).width) + 8; c.height = px + 12;
    ctx.font = `${px}px system-ui, sans-serif`;
    ctx.fillStyle = color; ctx.textBaseline = "middle";
    ctx.fillText(text, 4, c.height / 2);
    const tex = new T.CanvasTexture(c);
    tex.colorSpace = T.SRGBColorSpace;
    const sprite = new T.Sprite(new T.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
    sprite.scale.set(h * c.width / c.height, h, 1);
    sprite.center.set(0, 0.5);
    return sprite;
  }

  draw() {
    const T = this.T, el = this.renderer.domElement;
    const w = el.parentElement.clientWidth, h = HEIGHT;
    if (el.width !== Math.round(w * this.renderer.getPixelRatio()) || el.height !== Math.round(h * this.renderer.getPixelRatio())) {
      this.renderer.setSize(w, h);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }
    // markers follow their layer's box
    for (const layer of this.layers.values()) if (layer.markers) for (const o of layer.markers.values()) o.visible = layer.group.visible;
    // the world: TF as seen from the fixed frame
    const fixed = this.fixedFrame();
    this.world.matrix.identity();
    this.world.updateMatrixWorld(true);   // the frames' matrixWorld, relative to tfRoot
    if (fixed) this.world.matrix.copy(this.frames.get(fixed).obj.matrixWorld.clone().invert());
    if (this.select.value === "" && fixed) this.select.options[0].textContent = `(auto: ${fixed})`;
    this.view.setInfo(this.errors.size ? [...this.errors].map(([k, e]) => `${k}: ${e}`).join(" · ")
      : this.frames.size ? `${this.frames.size} frames · fixed ${fixed}` : "");
    // the camera
    const o = this.orbit;
    this.camera.position.set(
      o.target.x + o.dist * Math.cos(o.pitch) * Math.cos(o.yaw),
      o.target.y + o.dist * Math.cos(o.pitch) * Math.sin(o.yaw),
      o.target.z + o.dist * Math.sin(o.pitch));
    this.camera.lookAt(o.target);
    this.renderer.render(this.scene, this.camera);
  }
}
