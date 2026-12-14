// The Gamepad panel: a gamepad drawn on the page, which publishes /joy (sensor_msgs/Joy) and
// /cmd_vel (geometry_msgs/Twist) through the bridge (bridge.js). Drag its sticks with the mouse or a
// finger (one finger a stick), press its buttons, or, while the panel has the focus, use W A S D or
// the arrow keys for the left stick. A real gamepad (the Gamepad API) is used when one is connected,
// and the drawing follows it.
//
// /joy, as the joy package publishes it: axes [left X, left Y, right X, right Y], positive left and
// up, in [-1, 1]; buttons [A, B, X, Y, LB, RB] (the browser's standard mapping), 0 or 1.
// /cmd_vel: the left stick, up for forward (linear.x, up to MAX_LINEAR) and left for a left turn
// (angular.z, up to MAX_ANGULAR). Sent while the stick is off center, and once more as zero when it
// comes back, so that other publishers of /cmd_vel are not overridden while nobody touches it.
import { makePanel } from "./panels.js";

const RATE = 20;            // messages a second
const MAX_LINEAR = 0.5;     // m/s
const MAX_ANGULAR = 1.0;    // rad/s
const DEADZONE = 0.08;
const BUTTONS = ["A", "B", "X", "Y", "LB", "RB"];

const SVG = `
<svg viewBox="0 0 480 230" class="pad">
  <path class="shell" d="M120 40 h240 a90 90 0 0 1 86 116 l-18 48 a34 34 0 0 1 -58 6 l-40 -50 h-180 l-40 50 a34 34 0 0 1 -58 -6 l-18 -48 a90 90 0 0 1 86 -116 z"/>
  <rect class="btn" data-b="4" x="70" y="10" width="90" height="24" rx="10"/><text x="115" y="27">LB</text>
  <rect class="btn" data-b="5" x="320" y="10" width="90" height="24" rx="10"/><text x="365" y="27">RB</text>
  <g class="stick" data-s="0"><circle class="well" cx="130" cy="110" r="46"/><circle class="knob" cx="130" cy="110" r="24"/></g>
  <g class="stick" data-s="1"><circle class="well" cx="290" cy="160" r="40"/><circle class="knob" cx="290" cy="160" r="21"/></g>
  <circle class="btn" data-b="3" cx="360" cy="78" r="17"/><text x="360" y="83">Y</text>
  <circle class="btn" data-b="2" cx="326" cy="110" r="17"/><text x="326" y="115">X</text>
  <circle class="btn" data-b="1" cx="394" cy="110" r="17"/><text x="394" y="115">B</text>
  <circle class="btn" data-b="0" cx="360" cy="142" r="17"/><text x="360" y="147">A</text>
</svg>`;

const KEYS = { KeyW: [0, 1], ArrowUp: [0, 1], KeyS: [0, -1], ArrowDown: [0, -1], KeyA: [1, 0], ArrowLeft: [1, 0], KeyD: [-1, 0], ArrowRight: [-1, 0] };

let open = null;

export function toggleGamepad(bridge, container) {
  if (open) { open.close(); return; }
  const joy = bridge.publisher("/joy", "sensor_msgs/msg/Joy");
  const twist = bridge.publisher("/cmd_vel", "geometry_msgs/msg/Twist");
  let timer = 0, raf = 0;
  const close = () => {
    clearInterval(timer);
    cancelAnimationFrame(raf);
    if (moving) twist.publish({});   // stop what it was driving
    joy.close();
    twist.close();
    view.panel.remove();
    open = null;
  };
  const view = makePanel(container, close);
  open = { close };
  view.setTitle("Gamepad");
  view.panel.insertAdjacentHTML("beforeend", SVG);
  view.panel.tabIndex = 0;   // for the keys
  const svg = view.panel.querySelector("svg");

  // What the drawn pad (pointer and keys) holds; a real gamepad's state replaces it while one is connected
  const axes = [0, 0, 0, 0];
  const buttons = new Array(BUTTONS.length).fill(0);
  const keys = new Set();
  let pad = null;   // the real gamepad's id
  let moving = false;

  const sticks = [...svg.querySelectorAll(".stick")].map((g) => ({
    g, well: g.querySelector(".well"), knob: g.querySelector(".knob"), pointer: null,
  }));
  const toSvg = (e) => {
    const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
    return [pt.x, pt.y];
  };
  const setStick = (i, x, y, round = true) => {   // x, y in [-1, 1], positive left and up
    // the drawn sticks move in a circle; a real gamepad's axes are passed on as they are
    const len = Math.hypot(x, y);
    if (round && len > 1) { x /= len; y /= len; }
    axes[2 * i] = x;
    axes[2 * i + 1] = y;
  };
  for (const [i, s] of sticks.entries()) {
    const move = (e) => {
      const [px, py] = toSvg(e);
      const r = +s.well.getAttribute("r");
      setStick(i, -(px - +s.well.getAttribute("cx")) / r, -(py - +s.well.getAttribute("cy")) / r);
    };
    s.g.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      view.panel.focus();
      s.pointer = e.pointerId;
      s.g.setPointerCapture(e.pointerId);
      move(e);
    });
    s.g.addEventListener("pointermove", (e) => { if (s.pointer === e.pointerId) move(e); });
    const release = (e) => { if (s.pointer === e.pointerId) { s.pointer = null; setStick(i, 0, 0); } };
    s.g.addEventListener("pointerup", release);
    s.g.addEventListener("pointercancel", release);
  }
  for (const el of svg.querySelectorAll(".btn")) {
    const b = +el.dataset.b;
    el.addEventListener("pointerdown", (e) => { e.preventDefault(); view.panel.focus(); el.setPointerCapture(e.pointerId); buttons[b] = 1; });
    const up = () => { buttons[b] = 0; };
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  }
  const keysToStick = () => {
    if (sticks[0].pointer !== null) return;
    let x = 0, y = 0;
    for (const k of keys) { x += KEYS[k][0]; y += KEYS[k][1]; }
    setStick(0, x, y);
  };
  view.panel.addEventListener("keydown", (e) => {
    if (!KEYS[e.code]) return;
    e.preventDefault();
    keys.add(e.code);
    keysToStick();
  });
  view.panel.addEventListener("keyup", (e) => { if (keys.delete(e.code)) keysToStick(); });
  view.panel.addEventListener("blur", () => { keys.clear(); keysToStick(); });

  // The real gamepad, if one is connected: the first with the standard mapping, or the first
  const readPad = () => {
    const pads = [...(navigator.getGamepads?.() ?? [])].filter(Boolean);
    const gp = pads.find((p) => p.mapping === "standard") ?? pads[0];
    if (!gp) {
      // unplugged: let go of what it held
      if (pad !== null) { axes.fill(0); buttons.fill(0); pad = null; }
      return;
    }
    pad = gp.id;
    const a = (i) => {
      const v = -(gp.axes[i] ?? 0);   // the browser's are positive right and down
      return Math.abs(v) < DEADZONE ? 0 : v;
    };
    setStick(0, a(0), a(1), false);
    setStick(1, a(2), a(3), false);
    for (let i = 0; i < buttons.length; i++) buttons[i] = gp.buttons[i]?.pressed ? 1 : 0;
  };

  // Draw it as it is
  const draw = () => {
    readPad();
    for (const [i, s] of sticks.entries()) {
      const r = +s.well.getAttribute("r");
      s.knob.setAttribute("cx", +s.well.getAttribute("cx") - axes[2 * i] * r);
      s.knob.setAttribute("cy", +s.well.getAttribute("cy") - axes[2 * i + 1] * r);
      s.g.classList.toggle("on", axes[2 * i] !== 0 || axes[2 * i + 1] !== 0);
    }
    for (const el of svg.querySelectorAll(".btn")) el.classList.toggle("on", buttons[+el.dataset.b] === 1);
    raf = requestAnimationFrame(draw);
  };
  raf = requestAnimationFrame(draw);

  const fmt = (v) => (v >= 0 ? "+" : "") + v.toFixed(2);
  timer = setInterval(() => {
    joy.publish({ header: { stamp: "now", frame_id: "joy" }, axes: [...axes], buttons: [...buttons] });
    const lin = axes[1] * MAX_LINEAR, ang = axes[0] * MAX_ANGULAR;
    const on = lin !== 0 || ang !== 0;
    if (on || moving) twist.publish({ linear: { x: lin }, angular: { z: ang } });
    moving = on;
    view.setInfo(`/joy /cmd_vel ${fmt(lin)} m/s ${fmt(ang)} rad/s` + (pad ? ` · ${pad.replace(/\s*\(.*$/, "")}` : " · drag, or W A S D"));
  }, 1000 / RATE);
}
