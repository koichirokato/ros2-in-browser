// The Sim panel: a robot in a 2D room, simulated and drawn on the page, that talks ROS 2 through the
// bridge (bridge.js). It drives as /cmd_vel (geometry_msgs/Twist) says, as a differential drive
// robot does (linear.x and angular.z), and publishes:
//   /odom   nav_msgs/Odometry, odom -> base_link, 20 a second
//   /tf     tf2_msgs/TFMessage, the same transform, 20 a second (with ?addons=tf, which has tf2_msgs)
//   /scan   sensor_msgs/LaserScan, frame base_link, 360 beams a turn, 10 a second
// The robot starts at the odom frame's origin, facing +x (right). It stops when /cmd_vel has been quiet
// for half a second, and at walls. Double-click the room to put it back at the start.
import { makePanel } from "./panels.js";

const ROOM = { w: 10, h: 7.5 };   // m, centered on the origin
const RADIUS = 0.2;               // the robot's, m
const STEP = 1 / 50;              // s
const CMD_TIMEOUT = 0.5;          // s
const SCAN = { beams: 360, min: 0.12, max: 8, rate: 10 };
const ODOM_RATE = 20;
const PX = 48;                    // pixels a meter
// The furniture: boxes [x0, y0, x1, y1] and round things [x, y, r], m
const BOXES = [[-5, -3.75, -4.9, 3.75], [4.9, -3.75, 5, 3.75], [-5, -3.75, 5, -3.65], [-5, 3.65, 5, 3.75],   // walls
  [1.5, -3.65, 1.7, -0.8], [-2.8, 1.2, -1.2, 1.6], [2.8, 1.6, 4.1, 2.6]];
const ROUNDS = [[-2.5, -1.8, 0.45], [3.2, -1.2, 0.3], [0.2, 2.4, 0.35]];

// The distance along a ray from (x, y) in direction (dx, dy) to the nearest thing, or Infinity
function cast(x, y, dx, dy) {
  let best = Infinity;
  for (const [x0, y0, x1, y1] of BOXES) {
    // slabs
    let t0 = -Infinity, t1 = Infinity;
    for (const [o, d, lo, hi] of [[x, dx, x0, x1], [y, dy, y0, y1]]) {
      if (d === 0) { if (o < lo || o > hi) { t0 = Infinity; break; } continue; }
      let a = (lo - o) / d, b = (hi - o) / d;
      if (a > b) [a, b] = [b, a];
      t0 = Math.max(t0, a); t1 = Math.min(t1, b);
    }
    if (t0 <= t1 && t0 >= 0 && t0 < best) best = t0;
  }
  for (const [cx, cy, r] of ROUNDS) {
    const ox = x - cx, oy = y - cy;
    const b = ox * dx + oy * dy, c = ox * ox + oy * oy - r * r, disc = b * b - c;
    if (disc < 0) continue;
    const t = -b - Math.sqrt(disc);
    if (t >= 0 && t < best) best = t;
  }
  return best;
}

// Whether a robot at (x, y) touches something
function hits(x, y) {
  for (const [x0, y0, x1, y1] of BOXES) {
    const nx = Math.max(x0, Math.min(x, x1)), ny = Math.max(y0, Math.min(y, y1));
    if (Math.hypot(x - nx, y - ny) < RADIUS) return true;
  }
  return ROUNDS.some(([cx, cy, r]) => Math.hypot(x - cx, y - cy) < r + RADIUS);
}

let open = null;

export function toggleSim(bridge, container) {
  if (open) { open.close(); return; }
  const odomPub = bridge.publisher("/odom", "nav_msgs/msg/Odometry");
  // tf2_msgs comes with the tf add-on (?addons=tf)
  let noTf = false;
  const tfPub = bridge.publisher("/tf", "tf2_msgs/msg/TFMessage", { onError: () => { noTf = true; } });
  const scanPub = bridge.publisher("/scan", "sensor_msgs/msg/LaserScan");
  const robot = { x: 0, y: 0, th: 0, v: 0, w: 0 };
  let cmd = { v: 0, w: 0, at: -Infinity }, gotCmd = false;
  const stopCmd = bridge.subscribe("/cmd_vel", (m) => {
    cmd = { v: m.linear?.x ?? 0, w: m.angular?.z ?? 0, at: performance.now() / 1000 };
    gotCmd = true;
  }, { type: "geometry_msgs/msg/Twist" });
  const trail = [];
  let hitPoints = [];   // where the last scan's beams hit, [x, y] in the room
  const timers = [];
  let raf = 0;
  const close = () => {
    timers.forEach(clearInterval);
    cancelAnimationFrame(raf);
    stopCmd();
    odomPub.close(); tfPub.close(); scanPub.close();
    view.panel.remove();
    open = null;
  };
  const view = makePanel(container, close);
  open = { close };
  view.setTitle("Sim");
  const canvas = document.createElement("canvas");
  canvas.width = ROOM.w * PX; canvas.height = ROOM.h * PX;
  canvas.title = "Double-click to put the robot back at the start";
  view.panel.append(canvas);
  const ctx = canvas.getContext("2d");
  canvas.addEventListener("dblclick", () => { Object.assign(robot, { x: 0, y: 0, th: 0, v: 0, w: 0 }); trail.length = 0; });

  // Physics
  timers.push(setInterval(() => {
    const fresh = performance.now() / 1000 - cmd.at < CMD_TIMEOUT;
    robot.v = fresh ? cmd.v : 0;
    robot.w = fresh ? cmd.w : 0;
    robot.th = Math.atan2(Math.sin(robot.th + robot.w * STEP), Math.cos(robot.th + robot.w * STEP));
    const nx = robot.x + robot.v * Math.cos(robot.th) * STEP, ny = robot.y + robot.v * Math.sin(robot.th) * STEP;
    if (!hits(nx, ny)) { robot.x = nx; robot.y = ny; }
    else if (!hits(nx, robot.y)) robot.x = nx;   // slide along what it touches
    else if (!hits(robot.x, ny)) robot.y = ny;
    else robot.v = 0;
    const last = trail.at(-1);
    if (!last || Math.hypot(last[0] - robot.x, last[1] - robot.y) > 0.05) { trail.push([robot.x, robot.y]); if (trail.length > 2000) trail.shift(); }
  }, STEP * 1000));

  // /odom and /tf
  timers.push(setInterval(() => {
    const q = { x: 0, y: 0, z: Math.sin(robot.th / 2), w: Math.cos(robot.th / 2) };
    const header = { stamp: "now", frame_id: "odom" };
    odomPub.publish({
      header, child_frame_id: "base_link",
      pose: { pose: { position: { x: robot.x, y: robot.y }, orientation: q } },
      twist: { twist: { linear: { x: robot.v }, angular: { z: robot.w } } },
    });
    tfPub.publish({ transforms: [{ header, child_frame_id: "base_link", transform: { translation: { x: robot.x, y: robot.y }, rotation: q } }] });
  }, 1000 / ODOM_RATE));

  // /scan: counterclockwise (REP 103) from straight behind (angle_min -π); inf where nothing is in range
  const inc = 2 * Math.PI / SCAN.beams;
  timers.push(setInterval(() => {
    const ranges = [];
    hitPoints = [];
    for (let i = 0; i < SCAN.beams; i++) {
      const a = robot.th - Math.PI + i * inc, dx = Math.cos(a), dy = Math.sin(a);
      const d = cast(robot.x, robot.y, dx, dy);
      if (d >= SCAN.min && d <= SCAN.max) { ranges.push(d); hitPoints.push([robot.x + d * dx, robot.y + d * dy]); }
      else ranges.push(Infinity);
    }
    scanPub.publish({
      header: { stamp: "now", frame_id: "base_link" },
      angle_min: -Math.PI, angle_max: Math.PI - inc, angle_increment: inc,
      time_increment: 0, scan_time: 1 / SCAN.rate, range_min: SCAN.min, range_max: SCAN.max, ranges,
    });
  }, 1000 / SCAN.rate));

  // Drawing: x right, y up
  const sx = (x) => (x + ROOM.w / 2) * PX, sy = (y) => (ROOM.h / 2 - y) * PX;
  // the room, which does not change, drawn once
  const room = new OffscreenCanvas(canvas.width, canvas.height);
  {
    const ctx = room.getContext("2d");
    ctx.fillStyle = "#1b1b1b";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = "#2a2a2a";
    ctx.lineWidth = 1;
    for (let x = -4; x <= 4; x++) { ctx.beginPath(); ctx.moveTo(sx(x), 0); ctx.lineTo(sx(x), canvas.height); ctx.stroke(); }
    for (let y = -3; y <= 3; y++) { ctx.beginPath(); ctx.moveTo(0, sy(y)); ctx.lineTo(canvas.width, sy(y)); ctx.stroke(); }
    ctx.fillStyle = "#555";
    for (const [x0, y0, x1, y1] of BOXES) ctx.fillRect(sx(x0), sy(y1), (x1 - x0) * PX, (y1 - y0) * PX);
    for (const [cx, cy, r] of ROUNDS) { ctx.beginPath(); ctx.arc(sx(cx), sy(cy), r * PX, 0, 2 * Math.PI); ctx.fill(); }
    // the odom frame's axes at the start
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#c33"; ctx.beginPath(); ctx.moveTo(sx(0), sy(0)); ctx.lineTo(sx(0.5), sy(0)); ctx.stroke();
    ctx.strokeStyle = "#3a3"; ctx.beginPath(); ctx.moveTo(sx(0), sy(0)); ctx.lineTo(sx(0), sy(0.5)); ctx.stroke();
  }
  let info = "";
  const draw = () => {
    ctx.drawImage(room, 0, 0);
    if (trail.length > 1) {
      ctx.strokeStyle = "#3b6e8f"; ctx.lineWidth = 2; ctx.beginPath();
      trail.forEach(([x, y], i) => i ? ctx.lineTo(sx(x), sy(y)) : ctx.moveTo(sx(x), sy(y)));
      ctx.lineTo(sx(robot.x), sy(robot.y));
      ctx.stroke();
    }
    ctx.fillStyle = "#f48771";
    for (const [x, y] of hitPoints) ctx.fillRect(sx(x) - 1.5, sy(y) - 1.5, 3, 3);
    ctx.fillStyle = "#9cdcfe";
    ctx.beginPath(); ctx.arc(sx(robot.x), sy(robot.y), RADIUS * PX, 0, 2 * Math.PI); ctx.fill();
    ctx.strokeStyle = "#1e1e1e"; ctx.lineWidth = 3; ctx.beginPath();
    ctx.moveTo(sx(robot.x), sy(robot.y));
    ctx.lineTo(sx(robot.x + RADIUS * Math.cos(robot.th)), sy(robot.y + RADIUS * Math.sin(robot.th)));
    ctx.stroke();
    const deg = (robot.th * 180 / Math.PI).toFixed(0);
    const text = `x ${robot.x.toFixed(2)} y ${robot.y.toFixed(2)} θ ${deg}° · ${robot.v.toFixed(2)} m/s ${robot.w.toFixed(2)} rad/s` + (gotCmd ? "" : " · waiting for /cmd_vel") + (noTf ? " · no /tf without ?addons=tf" : "");
    if (text !== info) view.setInfo(info = text);
    raf = requestAnimationFrame(draw);
  };
  raf = requestAnimationFrame(draw);
}
