// unkernel の Debian を起動し、ROS 2 の環境（ros.erofs）を /opt/rosenv にマウントする。
// ros.erofs は RoboStack の ROS 2 Jazzy（linux-aarch64）を erofs にしたもので、
// HTTP の Range リクエストで、使う部分だけが読み込まれる。
import { createKernel } from "./vendor/unkernel/web.mjs";

const status = (s) => { document.getElementById("status").textContent = s; console.log("[page]", s); };
const t0 = performance.now();
const elapsed = () => `${((performance.now() - t0) / 1000).toFixed(1)} 秒`;

const term = new Terminal({ fontSize: 14, convertEol: false, scrollback: 5000 });
const fit = new FitAddon.FitAddon();
term.loadAddon(fit);
term.open(document.getElementById("term"));
fit.fit();

// 複数の CPU には共有メモリ（cross-origin isolated なページ）が必要
const isolated = globalThis.crossOriginIsolated === true;
const cpus = isolated ? Math.min(4, Math.max(1, Math.floor((navigator.hardwareConcurrency || 2) / 2))) : 1;

if (globalThis.waitingForServiceWorker) {
  status("Service Worker を登録しています。再読み込みします…");
} else try {
  // Worker で動かすときは、ディスクを BlockDevice ではなく spec で渡す。
  // ignoreValidator: GitHub Pages はエッジごとに ETag が異なるため、サイズだけで照合する
  // chunkSize: 1 回の Range リクエストで読む量。小さいと、初回の起動でリクエストの往復に時間がかかる
  const http = (name) => ({ kind: "http", url: new URL(name, location.href).href, readOnly: true, ignoreValidator: true, chunkSize: 1 << 20 });
  status(`Debian を起動しています（${cpus} CPU）…`);
  const vm = await createKernel({
    distro: http("debian.erofs"),
    disks: [http("ros.erofs")],         // /dev/wdb（/dev/wda は Debian のイメージ）
    memoryMiB: 2048,
    cpus,
    worker: isolated,
    consoleSize: { cols: term.cols, rows: term.rows },
    onOutput: (b) => term.write(b),
  });
  globalThis.vm = vm;                   // 動作確認用
  term.onData((d) => vm.write(d));
  term.onResize(({ cols, rows }) => vm.resize(cols, rows));
  addEventListener("resize", () => fit.fit());

  status("ROS 2 をマウントしています…");
  const setup = [
    "mkdir -p /opt/rosenv",
    "mount -t erofs -o ro /dev/wdb /opt/rosenv",
    // 新しく開くシェルで、ROS 2 の環境を読み込む
    "printf '%s\\n' 'export PATH=/opt/rosenv/bin:$PATH ROS_LOCALHOST_ONLY=1' '. /opt/rosenv/setup.bash' > /etc/profile.d/ros.sh",
    "echo '. /etc/profile.d/ros.sh' >> /etc/bash.bashrc",
  ].join(" && ");
  const r = await vm.exec("sh", ["-c", setup], { user: "root" });
  if (r.exitCode !== 0) throw new Error(`ROS 2 のマウントに失敗 (${r.exitCode}): ${r.stderr}`);
  // 起動済みのシェルにも読み込ませる
  vm.write(". /etc/profile.d/ros.sh; clear; echo \"ROS_DISTRO=$ROS_DISTRO\"\n");
  status(`準備ができました（${elapsed()}、${cpus} CPU）`);
  document.title = "ready: " + document.title;
  term.focus();
} catch (e) {
  status(`失敗しました: ${e.message ?? e}`);
  console.error(e);
}
