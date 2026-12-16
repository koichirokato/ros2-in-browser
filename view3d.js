// The 3D panel: what RViz shows, drawn with three.js (WebGL) on the page, through the bridge (bridge.js).
//   TF          /tf and /tf_static (tf2_msgs/TFMessage, the tf add-on, mounted before the bridge starts): each frame's axes (x red,
//               y green, z blue) and name, and a line to its parent
//   LaserScan   sensor_msgs/LaserScan topics: the points, in their frame
//   Odometry    nav_msgs/Odometry topics: the path, in their frame
//   Marker      visualization_msgs/Marker and MarkerArray topics: cubes, spheres, cylinders, arrows,
//               lines, points and text
// Everything is drawn in the fixed frame (chosen in the panel; odom, map or the first root by default),
// z up as in ROS. Drag to turn the view, Shift-drag or right-drag to move it, wheel to zoom.
// Topics of those types are found in the graph and shown, each with a box to hide it.
import { singlePanel } from "./panels.js";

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

let T = null;   // three.js, loaded when the panel first opens (vendor/three, about 2 MB)

// A geometry_msgs Point or Vector3, and a Quaternion (fields left out are 0, w 1)
const vec = (p = {}) => new T.Vector3(p.x ?? 0, p.y ?? 0, p.z ?? 0);
const quat = (q = {}) => {
  const r = new T.Quaternion(q.x ?? 0, q.y ?? 0, q.z ?? 0, q.w ?? 1);
  return r.lengthSq() > 0 ? r.normalize() : r.identity();
};
// what changes each message: drawn whatever three.js thinks of its bounds
const dynamic = (obj) => { obj.frustumCulled = false; return obj; };

// toggle3d(container, bridge)
export const { toggle: toggle3d } = singlePanel("3D", (view, bridge) => {
  let made = null;
  if (T) made = new View3d(view, bridge);
  else {
    view.setInfo("loading three.js…");
    import("./vendor/three/three.module.js").then((m) => {
      T = m;
      if (!view.closed) made = new View3d(view, bridge);
    }, (e) => view.setInfo(`three.js: ${e.message ?? e}`));
  }
  return () => made?.close();
});

class View3d {
  constructor(view, bridge) {
    this.view = view;
    this.bridge = bridge;
    this.subs = [];             // unsubscribe functions
    this.layers = new Map();    // topic -> { group, frame, markers (Marker topics) }
    this.frames = new Map();    // frame id -> { obj, parent, line }
    this.fixed = "";            // the fixed frame chosen ("" for automatic)
    this.errors = new Map();    // "TF" or a topic -> what failed, shown in the info line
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
    const renderer = this.renderer = new T.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(devicePixelRatio || 1);
    renderer.setClearColor(0x191919);
    stage.append(renderer.domElement);
    this.scene = new T.Scene();
    this.camera = new T.PerspectiveCamera(50, 1, 0.05, 500);
    this.camera.up.set(0, 0, 1);
    const grid = new T.GridHelper(20, 20, 0x555555, 0x333333);
    grid.rotation.x = Math.PI / 2;   // into the xy plane
    this.scene.add(grid);
    this.world = new T.Group();          // what is in the fixed frame
    this.world.matrixAutoUpdate = false;
    this.scene.add(this.world);
    this.tfRoot = new T.Group();          // the frames as TF has them
    this.world.add(this.tfRoot);
    this.orbit = { target: new T.Vector3(0, 0, 0), dist: 7, yaw: -2.2, pitch: 0.8 };
    this.bindOrbit(renderer.domElement);

    // TF; the other topics are found in the graph
    this.subscribeTf();
    this.refresh();
    this.timer = setInterval(() => this.refresh(), 2000);
    const loop = () => { if (!view.closed) { this.draw(); this.raf = requestAnimationFrame(loop); } };
    this.raf = requestAnimationFrame(loop);
  }

  close() {
    clearInterval(this.timer);
    cancelAnimationFrame(this.raf);
    for (const stop of this.subs) stop();
    this.renderer.dispose();
    this.renderer.forceContextLoss();   // (a browser keeps only a few WebGL contexts)
  }

  // Subscribe, with what fails shown in the info line under key until a message comes
  subscribe(key, topic, onMessage, options) {
    this.subs.push(this.bridge.subscribe(topic, (m) => { this.errors.delete(key); onMessage(m); },
      { ...options, onError: (e) => this.errors.set(key, e) }));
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
        const right = new T.Vector3(Math.sin(o.yaw), -Math.cos(o.yaw), 0);
        const up = new T.Vector3(-Math.cos(o.yaw) * Math.sin(o.pitch), -Math.sin(o.yaw) * Math.sin(o.pitch), Math.cos(o.pitch));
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
  // (/tf is taken without a rate: its publishers each send their own frames, and a rate would keep
  // only the newest message)
  subscribeTf() {
    const take = (m) => { for (const t of m.transforms ?? []) this.setTransform(t); };
    const onAddon = (e) => e + (/tf2_msgs/.test(e) ? " (the tf add-on could not be loaded)" : "");
    for (const topic of ["/tf", "/tf_static"]) {
      this.subs.push(this.bridge.subscribe(topic, (m) => { this.errors.delete("TF"); take(m); },
        { type: "tf2_msgs/msg/TFMessage", onError: (e) => this.errors.set("TF", onAddon(e)) }));
    }
  }

  // The object of a frame (made when it is first named), or tfRoot for no frame
  frameObj(id) {
    id = (id || "").replace(/^\//, "");
    return id ? this.frame(id).obj : this.tfRoot;
  }

  frame(id) {
    id = id.replace(/^\//, "");
    let f = this.frames.get(id);
    if (f) return f;
    const obj = new T.Group();
    obj.add(new T.AxesHelper(0.5));
    const label = this.textSprite(id, 0.16);
    label.position.set(0.05, 0, 0.15);
    obj.add(label);
    const line = dynamic(new T.Line(new T.BufferGeometry().setFromPoints([new T.Vector3(), new T.Vector3()]), new T.LineBasicMaterial({ color: 0xd28e05 })));
    line.visible = false;
    obj.add(line);
    this.tfRoot.add(obj);
    f = { obj, parent: null, line };
    this.frames.set(id, f);
    this.select.append(new Option(id, id));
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
    child.obj.position.copy(vec(t.transform.translation));
    child.obj.quaternion.copy(quat(t.transform.rotation));
    // the line from the child to its parent, in the child's frame
    const back = vec(t.transform.translation).negate().applyQuaternion(child.obj.quaternion.clone().invert());
    const pos = child.line.geometry.attributes.position;
    pos.setXYZ(1, back.x, back.y, back.z);
    pos.needsUpdate = true;
    child.line.visible = true;
  }

  // The fixed frame: the one chosen, or odom, map, or the first root
  fixedFrame() {
    if (this.fixed && this.frames.has(this.fixed)) return this.fixed;
    for (const id of ["map", "odom"]) if (this.frames.has(id)) return id;
    for (const [id, f] of this.frames) if (!f.parent) return id;
    return null;
  }

  // ---- Topics ----
  async refresh() {
    let topics;
    try { topics = await this.bridge.topics(); } catch { return; }
    if (this.view.closed) return;
    for (const [name, types] of topics) {
      const type = types.find((t) => TYPES[t]);
      if (type && !this.layers.has(name)) this.addLayer(name, TYPES[type], type);
    }
  }

  addLayer(topic, kind, type) {
    const layer = { group: new T.Group(), frame: null };
    this.layers.set(topic, layer);
    // where the layer goes: under its frame's object, once the frame is known
    const place = (frameId) => {
      if (layer.frame === frameId) return;
      layer.frame = frameId;
      this.frameObj(frameId).add(layer.group);
    };
    if (kind === "scan") {
      const geo = new T.BufferGeometry();
      layer.group.add(dynamic(new T.Points(geo, new T.PointsMaterial({ color: COLORS.scan, size: 3, sizeAttenuation: false }))));
      this.subscribe(topic, topic, (m) => {
        place(m.header?.frame_id);
        const xyz = [];
        m.ranges.forEach((r, i) => {
          if (r === null || r < m.range_min || r > m.range_max) return;
          const a = m.angle_min + i * m.angle_increment;
          xyz.push(r * Math.cos(a), r * Math.sin(a), 0);
        });
        geo.setAttribute("position", new T.Float32BufferAttribute(xyz, 3));
      }, { type, rate: SCAN_RATE });
    } else if (kind === "odom") {
      const positions = new Float32Array(PATH_POINTS * 3);
      const geo = new T.BufferGeometry();
      geo.setAttribute("position", new T.BufferAttribute(positions, 3));
      geo.setDrawRange(0, 0);
      layer.group.add(dynamic(new T.Line(geo, new T.LineBasicMaterial({ color: COLORS.odom }))));
      let n = 0;
      this.subscribe(topic, topic, (m) => {
        place(m.header?.frame_id);
        const p = vec(m.pose?.pose?.position);
        if (n > 0 && p.distanceTo(new T.Vector3().fromArray(positions, (n - 1) * 3)) < 0.02) return;
        if (n === PATH_POINTS) { positions.copyWithin(0, 3); n--; }
        p.toArray(positions, n * 3);
        n++;
        geo.setDrawRange(0, n);
        geo.attributes.position.needsUpdate = true;
      }, { type, rate: ODOM_RATE });
    } else {
      // markers: each (ns, id) is an object under its own frame
      layer.markers = new Map();
      const take = (mk) => this.marker(layer, mk);
      this.subscribe(topic, topic, (m) => {
        if (kind === "markers") (m.markers ?? []).forEach(take); else take(m);
      }, { type });
    }
    // a box to hide it
    const label = document.createElement("label");
    label.innerHTML = '<input type="checkbox" checked> <span></span>';
    label.querySelector("span").textContent = topic;
    label.querySelector("input").addEventListener("change", (e) => {
      layer.group.visible = e.target.checked;
      for (const o of layer.markers?.values() ?? []) o.visible = e.target.checked;
    });
    this.layersEl.append(label);
  }

  // A visualization_msgs/Marker: ADD (0) or MODIFY, DELETE (2), DELETEALL (3)
  marker(layer, m) {
    const key = `${m.ns}/${m.id}`;
    const remove = (o) => { o.removeFromParent(); o.traverse((c) => { c.geometry?.dispose(); c.material?.map?.dispose(); c.material?.dispose?.(); }); };
    if (m.action === 3) { for (const o of layer.markers.values()) remove(o); layer.markers.clear(); return; }
    const old = layer.markers.get(key);
    if (old) { remove(old); layer.markers.delete(key); }
    if (m.action === 2) return;
    const c = m.color ?? {}, s = m.scale ?? {}, a = c.a ?? 1;
    const color = new T.Color(c.r ?? 1, c.g ?? 1, c.b ?? 1);
    const look = { color, transparent: a < 1, opacity: a };
    const mesh = (geo) => new T.Mesh(geo, new T.MeshBasicMaterial(look));
    const pts = (m.points ?? []).map(vec);
    let o;
    switch (m.type) {
      case 0: {   // ARROW: along x, scale.x long, scale.y and z its width and height; or, with two
        // points, from the first to the second, scale.x the shaft's diameter, y the head's and z its length
        const two = pts.length === 2;
        const len = two ? pts[0].distanceTo(pts[1]) : s.x || 1;
        const r = (two ? s.x || 0.05 : s.y || 0.1) / 2, headR = (two ? s.y || 0.1 : s.z || 0.2) / 2;
        const headLen = two ? Math.min(s.z || len * 0.23, len) : len * 0.23;
        o = new T.Group();
        const shaft = mesh(new T.CylinderGeometry(r, r, len - headLen, 16));
        shaft.rotation.z = -Math.PI / 2; shaft.position.x = (len - headLen) / 2;
        const head = mesh(new T.ConeGeometry(headR, headLen, 16));
        head.rotation.z = -Math.PI / 2; head.position.x = len - headLen / 2;
        o.add(shaft, head);
        if (two && len > 0) {
          o.position.copy(pts[0]);
          o.quaternion.setFromUnitVectors(new T.Vector3(1, 0, 0), pts[1].clone().sub(pts[0]).normalize());
        }
        break;
      }
      case 1: o = mesh(new T.BoxGeometry(1, 1, 1)); break;                              // CUBE
      case 2: o = mesh(new T.SphereGeometry(0.5, 24, 16)); break;                       // SPHERE
      case 3: o = mesh(new T.CylinderGeometry(0.5, 0.5, 1, 24).rotateX(Math.PI / 2)); break;   // CYLINDER: along z
      case 4: o = new T.Line(new T.BufferGeometry().setFromPoints(pts), new T.LineBasicMaterial(look)); break;           // LINE_STRIP
      case 5: o = new T.LineSegments(new T.BufferGeometry().setFromPoints(pts), new T.LineBasicMaterial(look)); break;   // LINE_LIST
      case 6: case 7: case 8: {   // CUBE_LIST, SPHERE_LIST, POINTS: points of scale.x
        const geo = new T.BufferGeometry().setFromPoints(pts);
        const colors = m.colors?.length === pts.length;
        if (colors) geo.setAttribute("color", new T.Float32BufferAttribute(m.colors.flatMap((k) => [k.r, k.g, k.b]), 3));
        o = new T.Points(geo, new T.PointsMaterial({ ...look, color: colors ? 0xffffff : color, vertexColors: colors, size: s.x || 0.05 }));
        break;
      }
      case 9: o = this.textSprite(m.text ?? "", s.z || 0.2, `rgb(${255 * (c.r ?? 1)},${255 * (c.g ?? 1)},${255 * (c.b ?? 1)})`); break;   // TEXT_VIEW_FACING
      default: return;   // MESH_RESOURCE, TRIANGLE_LIST: not drawn
    }
    if (m.type >= 1 && m.type <= 3) o.scale.set(s.x || 1, s.y || 1, s.z || 1);
    // its pose, in its frame
    const wrap = new T.Group();
    wrap.add(o);
    wrap.position.copy(vec(m.pose?.position));
    wrap.quaternion.copy(quat(m.pose?.orientation));
    wrap.visible = layer.group.visible;
    this.frameObj(m.header?.frame_id).add(wrap);
    layer.markers.set(key, wrap);
  }

  // Text that faces the camera, height h (m)
  textSprite(text, h, color = "#efefef") {
    const c = document.createElement("canvas"), ctx = c.getContext("2d");
    const font = "48px system-ui, sans-serif";
    ctx.font = font;
    c.width = Math.ceil(ctx.measureText(text).width) + 8; c.height = 60;
    ctx.font = font;   // (sizing the canvas reset it)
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
    const el = this.renderer.domElement;
    const w = el.parentElement.clientWidth, h = HEIGHT;
    if (el.width !== Math.round(w * this.renderer.getPixelRatio()) || el.height !== Math.round(h * this.renderer.getPixelRatio())) {
      this.renderer.setSize(w, h);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }
    // the world: TF as seen from the fixed frame
    const fixed = this.fixedFrame();
    this.world.matrix.identity();
    this.world.updateMatrixWorld(true);   // the frames' matrixWorld, relative to tfRoot
    if (fixed) this.world.matrix.copy(this.frames.get(fixed).obj.matrixWorld).invert();
    const auto = this.select.options[0], autoText = fixed ? `(auto: ${fixed})` : "(auto)";
    if (auto.textContent !== autoText) auto.textContent = autoText;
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
