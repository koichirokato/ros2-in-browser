---
title: ブラウザを開くだけで ROS 2 Jazzy が動く ― Linux を WebAssembly で動かす unkernel で ros2 run してみた
tags:
  - ROS2
  - WebAssembly
  - Linux
  - ServiceWorker
  - GitHubPages
private: false
---

## はじめに

ブラウザのタブで Debian 13 を起動し、その上で ROS 2 Jazzy を動かすページを作りました。インストールもディスクイメージのインポートも不要で、URL を開けばすぐに `ros2 run` が使えます。

- デモ: https://koichirokato.github.io/ros2-in-browser/
- リポジトリ: https://github.com/koichirokato/ros2-in-browser

![ページの様子](https://raw.githubusercontent.com/koichirokato/ros2-in-browser/main/docs/web-page.png)

土台には、Linux カーネルを WebAssembly にコンパイルした [unkernel](https://github.com/pithings/unkernel) の SDK を使っています。ROS 2 本体は [RoboStack](https://robostack.github.io/)（conda-forge 上の ROS 2 パッケージ）の linux-aarch64 版です。

## できること

ページを開くと、ヘッダーの表示が `Ready` になったらコンソールが使えます。

```sh
ros2 run demo_nodes_cpp talker
```

**+ New tab**（または Alt+T）で新しいシェルを開き、そこで listener を動かすと、talker と listener がブラウザ内で通信します。

```sh
ros2 run demo_nodes_py listener
```

![コンソールで talker、新しいタブで listener](https://raw.githubusercontent.com/koichirokato/ros2-in-browser/main/docs/tabs.gif)

各タブがそれぞれ独立したターミナルです。`exit` か × でタブを閉じられます。

イメージには tmux も入っているので、1つのターミナルを分割して複数ノードを動かすこともできます（`tmux` → `Ctrl+b %`）。

![tmux で C++ talker と Python listener](https://raw.githubusercontent.com/koichirokato/ros2-in-browser/main/docs/tmux.gif)

なお、ROS 2 の環境変数は `ROS_AUTOMATIC_DISCOVERY_RANGE=LOCALHOST` に設定しています。

## 仕組み

構成はシンプルで、静的ファイルだけで動きます（GitHub Pages で公開しています）。

| ファイル | 内容 |
| --- | --- |
| `debian.erofs` | unkernel が配布している Debian 13 のイメージ（78 MB） |
| `ros.erofs.000` 〜 `003` | RoboStack の ROS 2 Jazzy（`/opt/rosenv`）を lz4hc 圧縮の erofs にしたもの（239 MB）。64 MiB ずつに分割 |
| `sw.js` | Service Worker。分割したファイルを1つのファイルとして返し、COOP / COEP ヘッダーを付ける |
| `main.js` | Worker でカーネルを起動し、`ros.erofs` を `/dev/wdb` として `/opt/rosenv` にマウント。タブごとに pty 上のシェルを起動 |

### カーネルの起動とマウント

`main.js` では unkernel の `createKernel` に、Debian イメージと ROS 2 イメージを HTTP 上のディスクとして渡しています。

```js
const http = (name) => ({
  kind: "http",
  url: new URL(name, location.href).href,
  readOnly: true,
  ignoreValidator: true,   // GitHub Pages のエッジごとに ETag が違うのでサイズだけ確認
  chunkSize: 1 << 20,      // 1回の Range リクエストで 1 MiB 読む
});

const vm = await createKernel({
  distro: http("debian.erofs"),
  disks: [http("ros.erofs")],   // /dev/wdb
  memoryMiB: 2048,
  cpus,
  worker: isolated,
  consoleSize: { cols: term.cols, rows: term.rows },
  onOutput: (b) => term.write(b),
});
```

起動後に `vm.exec` で ROS 2 のイメージをマウントし、`/etc/profile.d/ros.sh` で `setup.bash` を読み込むようにしています。

```js
const setup = [
  "mkdir -p /opt/rosenv",
  "mount -t erofs -o ro /dev/wdb /opt/rosenv",
  "printf '%s\\n' 'export PATH=/opt/rosenv/bin:$PATH ROS_AUTOMATIC_DISCOVERY_RANGE=LOCALHOST' '. /opt/rosenv/setup.bash' > /etc/profile.d/ros.sh",
  "echo '. /etc/profile.d/ros.sh' >> /etc/bash.bashrc",
].join(" && ");
await vm.exec("sh", ["-c", setup], { user: "root" });
```

新しいタブは `vm.spawn("bash", ...)` で pty 付きのシェルを起動し、xterm.js とつないでいるだけです。

### ディスクは必要な分だけダウンロード

ディスクは HTTP Range リクエストで遅延読み込みされます。使った部分しかダウンロードしないため、合計 300 MB 超のイメージでもページ自体は約 1.5 秒で使える状態になります。

### Service Worker で GitHub Pages の制約を回避

GitHub Pages で公開するにあたり、制約が2つありました。

1. **レスポンスヘッダーを設定できない**
   複数 CPU で動かすには `SharedArrayBuffer` が必要で、そのためにはページが cross-origin isolated（COOP / COEP ヘッダー付き）である必要があります。そこで、[coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker) と同じ方法で Service Worker がヘッダーを付けています。初回アクセス時は Service Worker を登録してから1回リロードします。

2. **1ファイル 100 MB まで**
   `ros.erofs` は 239 MB あるので、64 MiB ずつに分割して配置し、Service Worker が Range リクエストに応じて各パーツの該当範囲を取得し、つなげて返しています。

```js
// 要求された範囲にかかるパーツを順に取得して、つなげてストリームで返す
for (let i = Math.floor(start / partSize); i <= Math.floor(end / partSize) && i < count; i++) {
  const base = i * partSize;
  const a = Math.max(start, base) - base;
  const b = Math.min(end, base + partSize - 1) - base;
  const r = await fetch(`${url}.${String(i).padStart(3, "0")}`, { headers: { Range: `bytes=${a}-${b}` } });
  const buf = new Uint8Array(await r.arrayBuffer());
  ctrl.enqueue(r.status === 206 ? buf : buf.subarray(a, b + 1));
}
```

カーネル側からは、1つの大きなファイルに Range リクエストを送っているように見えます。

## 速くするための工夫

### Python のバイトコードを同梱する

最も効果が大きかったのがこれです。

イメージは読み取り専用なので、`.pyc` が使えないと import のたびにコンパイルが走ります。conda がインストールする `.pyc` はタイムスタンプで検証されますが、erofs イメージは `-T0` で全ファイルのタイムスタンプを 0 にしているため、一致せず使われていませんでした。

そこで、ビルド時にホスト側の Python 3.14 ですべての `.pyc` を `unchecked-hash` 方式で作り直しています。バイトコードは CPU に依存しないので、aarch64 向けの環境でも x86_64 のホストで生成できます。

```sh
python3 -m compileall -q -f -j0 --invalidation-mode unchecked-hash /opt/rosenv/lib/python3.14
```

結果、初回の `ros2 run` が 41 秒 → 13 秒、`ros2 pkg list` が 11.4 秒 → 4.0 秒になりました。

### 1回のリクエストで 1 MiB 読む

`chunkSize` を小さくすると、初回実行時に多数の往復を待つことになります。1 MiB にしています。

### 圧縮は lz4hc

lzma にするとイメージは 154 MB まで小さくなりますが、unkernel のカーネルでマウントできませんでした（`Cannot allocate memory`）。そのため lz4hc を使っています。

### conda のプレフィックスに合わせる

conda はインストール先のパスをファイルに埋め込むため、ビルド時と同じ `/opt/rosenv` にマウントしています。

## 計測結果

Chromium、ローカルサーバー、2 CPU での計測です。

| 操作 | 時間 | ダウンロード量 |
| --- | --- | --- |
| ページを開いてから Ready まで | 1.5 秒 | - |
| `ros2 run demo_nodes_cpp talker` で最初のメッセージまで（初回） | 13.6 秒 | 92 MB |
| 同上（2回目） | 8.7 秒 | 0 |
| `ros2 run demo_nodes_py talker` で最初のメッセージまで（初回） | 16.8 秒 | 22 MB |
| 新しいタブの Python listener がコンソールの C++ talker を受信 | 10.0 秒 | - |

ネットワーク越しの場合は、初回はダウンロード時間が加わります。

## 自分でビルドする

Node.js、Python 3、`mkfs.erofs`（erofs-utils）が必要です。

```sh
./build.sh            # dist/ にビルド（初回は約3分）
node serve.mjs 8080   # http://127.0.0.1:8080/ で配信（Range 対応）
node check.mjs        # Chromium で開いて計測（Playwright が必要）
```

`build.sh` は [py-rattler](https://github.com/conda/rattler) で RoboStack のパッケージを `/opt/rosenv` にインストールし、erofs にまとめます。デフォルトで入るのは以下です。

- `ros-jazzy-ros-core`
- `ros-jazzy-demo-nodes-cpp`
- `ros-jazzy-demo-nodes-py`
- `ros-jazzy-rmw-zenoh-cpp`

環境変数 `SPECS` でパッケージを変えられます。

GitHub Pages への公開は `.github/workflows/pages.yml` を手動で実行します（Settings → Pages の Source を「GitHub Actions」にしておく必要があります）。

## ライセンス

リポジトリのコードは MIT License です。公開サイトには unkernel（SDK は MIT、Linux カーネルは GPL-2.0-only）、Debian、ROS 2 / conda-forge のパッケージ、xterm.js が含まれ、それぞれのライセンスに従います。

## まとめ

- unkernel を使うと、ブラウザ上の Linux で ROS 2 Jazzy がそのまま動きます
- 静的ファイルだけで構成でき、GitHub Pages で公開できます
- 読み取り専用イメージでは、Python のバイトコードを `unchecked-hash` で同梱するのが効果的でした

環境構築なしで ROS 2 を触ってみたい場面（勉強会や手軽なデモなど）で使えると思います。ぜひ試してみてください。
