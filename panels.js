// Panels in a column at the right of the terminals: image views (viewer.js) and the bridge's panels
// (topics.js, ...). Each has a bar with its title, a line of info and ×.

export function makePanel(container, onClose) {
  const panel = document.createElement("div");
  panel.className = "view";
  panel.innerHTML = '<div class="bar"><span class="title"></span><span class="info"></span><button title="Close">×</button></div>';
  panel.querySelector("button").addEventListener("click", onClose);
  container.append(panel);
  const title = panel.querySelector(".title"), info = panel.querySelector(".info");
  return {
    panel,
    setTitle: (t) => { title.textContent = t; },
    // (only when it changes: panels set it on each frame they draw)
    setInfo: (t) => { if (info.textContent !== t) info.textContent = t; },
  };
}

// A panel that a button opens and closes, one at a time (Topics, Gamepad, Sim, Plot, 3D).
// fill(view, ...args) puts its content in view.panel and returns what it made: a function, or an
// object with close(), which is called when the panel closes. view.closed is true once it has.
// toggle(container, ...args) opens or closes it; get(container, ...args) opens it if it is closed
// and returns what fill made.
export function singlePanel(title, fill) {
  let open = null;   // { made, close }
  const get = (container, ...args) => {
    if (open) return open.made;
    let made;
    const close = () => {
      if (view.closed) return;
      view.closed = true;
      open = null;
      view.panel.remove();
      if (typeof made === "function") made(); else made?.close();
    };
    const view = makePanel(container, close);
    view.setTitle(title);
    view.closed = false;
    open = { close };
    try {
      made = open.made = fill(view, ...args);
    } catch (e) {
      close();
      throw e;
    }
    return made;
  };
  return {
    toggle: (container, ...args) => { if (open) open.close(); else get(container, ...args); },
    get,
  };
}
