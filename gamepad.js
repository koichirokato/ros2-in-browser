// The Gamepad panel: a gamepad drawn on the page, which publishes /joy (sensor_msgs/Joy) through the
// bridge (bridge.js), as the joy package's game_controller_node does for a real one. Drag its sticks
// with the mouse or a finger (one finger a stick), press its buttons, or, while the panel has the
// focus, use W A S D or the arrow keys for the left stick and Space for A. While the left stick is
// moved so, A is held too (see pressed()). A real gamepad (the Gamepad API) is used when one is
// connected, and the drawing follows it.
//
// /joy has game_controller_node's layout (the joy package's README), so that what reads /joy, such as
// teleop_twist_joy, works as with a real gamepad: axes [left X, left Y, right X, right Y, left trigger,
// right trigger], the sticks positive left and up in [-1, 1], the triggers 0 released and -1 pressed;
// buttons (BUTTONS) 0 or 1.
//
// While its "/cmd_vel" box is checked (as it is at first), the panel also runs teleop_twist_joy (the
// teleop add-on, loaded then: addons.js), which turns /joy into /cmd_vel, so the Sim drives at once.
import { singlePanel } from "./panels.js";

const RATE = 20;            // messages a second, as joy's autorepeat_rate
const DEADZONE = 0.05;      // as joy's deadzone
// game_controller_node's buttons
const BUTTONS = ["A", "B", "X", "Y", "Back", "Guide", "Start", "LS", "RS", "LB", "RB", "Up", "Down", "Left", "Right",
  "Misc", "Paddle1", "Paddle2", "Paddle3", "Paddle4", "Touchpad"];
// The browser's standard mapping -> those (its LT and RT, 6 and 7, are axes 4 and 5)
const FROM_STANDARD = [0, 1, 2, 3, 9, 10, null, null, 4, 6, 7, 8, 11, 12, 13, 14, 5];

// The drawing: the body, the shoulder buttons behind it, the left stick and the face buttons at the
// top, the D-pad and the right stick below them
const D = (x, y, b) => `<rect class="btn" data-b="${b}" x="${x}" y="${y}" width="20" height="20" rx="3"/>`;
const SVG = `
<svg viewBox="0 0 480 250" class="pad">
  <rect class="btn shoulder" data-b="9" x="84" y="24" width="100" height="34" rx="14"/><text x="134" y="42">LB</text>
  <rect class="btn shoulder" data-b="10" x="296" y="24" width="100" height="34" rx="14"/><text x="346" y="42">RB</text>
  <path class="shell" d="M150 46 H330 C392 46 420 72 432 122 L450 196 C458 232 422 250 396 226 L352 186 H128 L84 226 C58 250 22 232 30 196 L48 122 C60 72 88 46 150 46 Z"/>
  <g class="stick" data-s="0"><circle class="well" cx="124" cy="104" r="34"/><circle class="knob" cx="124" cy="104" r="19"/></g>
  <g class="stick" data-s="1"><circle class="well" cx="298" cy="150" r="30"/><circle class="knob" cx="298" cy="150" r="17"/></g>
  ${D(176, 120, 11)}${D(176, 160, 12)}${D(156, 140, 13)}${D(196, 140, 14)}
  <rect class="dpad-center" x="176" y="140" width="20" height="20"/>
  <rect class="btn small" data-b="4" x="205" y="92" width="26" height="13" rx="6.5"/>
  <rect class="btn small" data-b="6" x="249" y="92" width="26" height="13" rx="6.5"/>
  <circle class="btn" data-b="3" cx="356" cy="74" r="15"/><text x="356" y="79">Y</text>
  <circle class="btn" data-b="2" cx="326" cy="104" r="15"/><text x="326" y="109">X</text>
  <circle class="btn" data-b="1" cx="386" cy="104" r="15"/><text x="386" y="109">B</text>
  <circle class="btn" data-b="0" cx="356" cy="134" r="15"/><text x="356" y="139">A</text>
</svg>`;

// teleop_twist_joy's defaults are for an older layout: the enable button is A, and the left stick drives
const TELEOP = "ros2 run teleop_twist_joy teleop_node --ros-args -p enable_button:=0 -p axis_linear.x:=1 -p axis_angular.yaw:=0";
// whether to run it, kept while the page is open
let teleopOn = true;

const KEYS = { KeyW: [0, 1], ArrowUp: [0, 1], KeyS: [0, -1], ArrowDown: [0, -1], KeyA: [1, 0], ArrowLeft: [1, 0], KeyD: [-1, 0], ArrowRight: [-1, 0] };

// addons: addons.js's Addons, to run teleop_twist_joy (null: no teleop add-on, so no box)
export const { toggle: toggleGamepad } = singlePanel("Gamepad", (view, bridge, addons) => {
  const joy = bridge.publisher("/joy", "sensor_msgs/msg/Joy");
  let timer = 0, raf = 0;
  view.panel.insertAdjacentHTML("beforeend", SVG);

  // "/cmd_vel": teleop_twist_joy, while checked
  let teleop = null, teleopError = "";
  const setTeleop = (on) => {
    teleop?.stop();
    teleop = null;
    teleopError = "";
    if (on) teleop = addons.run("teleop", TELEOP, { onExit: (e) => { teleopError = e; box.checked = false; teleop = null; } });
  };
  let box = null;
  if (addons) {
    view.panel.insertAdjacentHTML("beforeend", '<label class="padopt" title="Run teleop_twist_joy, which turns /joy into /cmd_vel (to drive the Sim)">' +
      '<input type="checkbox"> /joy → /cmd_vel (teleop_twist_joy)</label>');
    box = view.panel.querySelector(".padopt input");
    box.checked = teleopOn;
    box.addEventListener("change", () => { teleopOn = box.checked; setTeleop(teleopOn); });
    setTeleop(teleopOn);
  }
  view.panel.tabIndex = 0;   // for the keys
  const svg = view.panel.querySelector("svg");

  // What the drawn pad (pointer and keys) holds; a real gamepad's state replaces it while one is connected
  const axes = [0, 0, 0, 0, 0, 0];
  const buttons = new Array(BUTTONS.length).fill(0);
  const keys = new Set();
  let pad = null;   // the real gamepad's id

  const sticks = [...svg.querySelectorAll(".stick")].map((g) => {
    const well = g.querySelector(".well"), knob = g.querySelector(".knob");
    // travel: how far the knob moves from the center (it stays over its well)
    return { g, knob, cx: +well.getAttribute("cx"), cy: +well.getAttribute("cy"),
      travel: +well.getAttribute("r") - 0.6 * +knob.getAttribute("r"), pointer: null };
  });
  const btns = [...svg.querySelectorAll(".btn")].map((el) => [el, +el.dataset.b]);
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
      setStick(i, -(px - s.cx) / s.travel, -(py - s.cy) / s.travel);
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
    s.g.addEventListener("lostpointercapture", release);
  }
  for (const [el, b] of btns) {
    el.addEventListener("pointerdown", (e) => { e.preventDefault(); buttons[b] = 1; view.panel.focus(); el.setPointerCapture(e.pointerId); });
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
    if (e.code === "Space") { e.preventDefault(); buttons[0] = 1; return; }   // A
    if (!KEYS[e.code]) return;
    e.preventDefault();
    keys.add(e.code);
    keysToStick();
  });
  view.panel.addEventListener("keyup", (e) => {
    if (e.code === "Space") buttons[0] = 0;
    else if (keys.delete(e.code)) keysToStick();
  });
  // let go of everything when the panel loses the focus or the page is hidden
  const letGo = () => {
    for (const [i, s] of sticks.entries()) if (s.pointer !== null) { s.pointer = null; setStick(i, 0, 0); }
    keys.clear(); keysToStick();
    buttons.fill(0);
  };
  view.panel.addEventListener("blur", letGo);
  const onHidden = () => { if (document.hidden) letGo(); };
  document.addEventListener("visibilitychange", onHidden);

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
    buttons.fill(0);
    FROM_STANDARD.forEach((j, i) => { if (j !== null && gp.buttons[i]?.pressed) buttons[j] = 1; });
    axes[4] = -(gp.buttons[6]?.value ?? 0);
    axes[5] = -(gp.buttons[7]?.value ?? 0);
  };

  // The buttons as published: while the drawn left stick is moved (dragged, or with the keys), A is
  // held too, as a dead man's switch (teleop_twist_joy's enable button, -p enable_button:=0): a mouse
  // cannot drag and hold A at once, and letting go stops the robot. A real gamepad's are its own.
  const pressed = () => {
    const b = [...buttons];
    if (pad === null && (sticks[0].pointer !== null || keys.size)) b[0] = 1;
    return b;
  };

  // Draw it as it is
  const draw = () => {
    readPad();
    for (const [i, s] of sticks.entries()) {
      s.knob.setAttribute("cx", s.cx - axes[2 * i] * s.travel);
      s.knob.setAttribute("cy", s.cy - axes[2 * i + 1] * s.travel);
      s.g.classList.toggle("on", axes[2 * i] !== 0 || axes[2 * i + 1] !== 0);
    }
    const b = pressed();
    for (const [el, i] of btns) el.classList.toggle("on", b[i] === 1);
    raf = requestAnimationFrame(draw);
  };
  raf = requestAnimationFrame(draw);

  const fmt = (v) => (v >= 0 ? "+" : "") + v.toFixed(2);
  timer = setInterval(() => {
    const b = pressed();
    joy.publish({ header: { stamp: "now", frame_id: "joy" }, axes: [...axes], buttons: b });
    const held = BUTTONS.filter((_, i) => b[i]).join(" ");
    view.setInfo(`/joy${teleop ? " → /cmd_vel" : ""} · left ${fmt(axes[0])} ${fmt(axes[1])}` + (held ? ` · ${held}` : "") +
      (pad ? ` · ${pad.replace(/\s*\(.*$/, "")}` : " · drag, or W A S D and Space") +
      (teleopError ? ` · teleop_twist_joy stopped: ${teleopError}` : ""));
  }, 1000 / RATE);
  return () => {
    teleop?.stop();
    clearInterval(timer);
    cancelAnimationFrame(raf);
    joy.close();
    document.removeEventListener("visibilitychange", onHidden);
  };
});
