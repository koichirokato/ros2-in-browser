// Panels in a column at the right of the terminals: image views (viewer.js) and the bridge's panels
// (topics.js, ...). Each has a bar with its title, a line of info and ×.

export function makePanel(container, onClose) {
  const panel = document.createElement("div");
  panel.className = "view";
  panel.innerHTML = '<div class="bar"><span class="title"></span><span class="info"></span><button title="Close">×</button></div>';
  panel.querySelector("button").addEventListener("click", onClose);
  container.append(panel);
  return {
    panel,
    setTitle: (t) => { panel.querySelector(".title").textContent = t; },
    setInfo: (t) => { panel.querySelector(".info").textContent = t; },
  };
}
