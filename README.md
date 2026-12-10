# ROS 2 in the browser

[unkernel](https://github.com/pithings/unkernel)（Linux を WebAssembly にコンパイルしたもの）の SDK を組み込んだページです。URL を開くと、ブラウザの中で Debian 13 が起動します。ROS 2 Jazzy（RoboStack の linux-aarch64）がマウント済みなので、すぐに `ros2 run` を使えます。インストールも Import の操作も不要です。

![ページの画面](docs/web-page.png)

## 仕組み

| ファイル | 内容 |
| --- | --- |
| `debian.erofs` | unkernel の Debian 13 のイメージ（78 MB）。unkernel の GitHub Release から取得する |
| `ros.erofs.000`〜`003` | RoboStack の ROS 2 Jazzy（`/opt/rosenv`）を lz4hc で圧縮した erofs（239 MB）を、64 MiB ごとに分割したもの |
| `sw.js` | Service Worker。分割したファイルを 1 つのファイルとして返し（Range リクエストに対応）、COOP / COEP のヘッダーを付ける |
| `main.js` | カーネルを Worker で起動し、`ros.erofs` を `/dev/wdb` として渡して `/opt/rosenv` にマウントする |

- ディスクは HTTP の Range リクエストで、使う部分だけが読み込まれます。起動の準備は約 1.5 秒で終わります。
- GitHub Pages ではサーバーのヘッダーを設定できません。Service Worker が COOP / COEP を付けるので、ページは cross-origin isolated になり、複数の CPU（既定は 2）で動きます。初めて開いたときは、Service Worker を登録してから 1 回だけ再読み込みします。
- GitHub Pages は 1 ファイル 100 MB までのため、`ros.erofs` を分割しています。

## 測定結果（Chromium、ローカルのサーバー、2 CPU）

| 操作 | 時間 | 取得した量 |
| --- | --- | --- |
| ページを開いてから準備ができるまで | 1.5 秒 | ― |
| `ros2 run demo_nodes_cpp talker`（1 回目）の最初の送信まで | 13.6 秒 | 92 MB |
| 同（2 回目） | 8.7 秒 | 0 |
| `ros2 run demo_nodes_py talker`（1 回目）の最初の送信まで | 16.8 秒 | 22 MB |
| C++ の talker と Python の listener（`ros2 run`、60 秒） | 56 件を送信し、53 件を受信 | ― |

ネットワーク越しに配信する場合、1 回目は取得の時間が上乗せされます。

## 速くするために行ったこと

- **Python のバイトコードを入れる。** イメージは読み取り専用なので、`.pyc` がないと import のたびにコンパイルし直します。conda が入れた `.pyc` は更新時刻で照合する方式なので、`-T0`（すべての時刻を 0 にする）で作ったイメージでは使われません。ホストの Python 3.14 で、すべてを `unchecked-hash` 方式で作り直しました（`compileall -f --invalidation-mode unchecked-hash`）。これにより、`ros2 run` の 1 回目は 41 秒から 13 秒に、`ros2 pkg list` は 11.4 秒から 4.0 秒になりました。
- **読み込みの単位を 1 MiB にする**（`chunkSize`）。
- **lz4hc で圧縮する。** lzma で圧縮すると 154 MB まで小さくなりますが、unkernel のカーネルではマウントできませんでした（`Cannot allocate memory`）。

## 組み立てと確認

必要なもの: Node.js、Python 3、`mkfs.erofs`（erofs-utils）

```sh
./build.sh                 # dist/ に組み立てる（初回は 3 分ほど）
node serve.mjs 8080        # http://127.0.0.1:8080/ で配信する（Range に対応）
node check.mjs             # Chromium で開き、上の測定を行う（Playwright が必要）
```

`build.sh` は、[`scripts/mkenv.py`](scripts/mkenv.py)（py-rattler）で ROS 2 の環境を `/opt/rosenv` に展開します。conda はパスを埋め込むため、ゲストでも同じパスにマウントします。ホストの Python 3.14 は `/opt/rosenv-host` に作ります。

## GitHub Pages に公開する

[`.github/workflows/pages.yml`](.github/workflows/pages.yml) が、`build.sh` で組み立てた `dist/` を GitHub Pages に公開します。手動で実行したときだけ動きます。

1. リポジトリの Settings → Pages で、Source を「GitHub Actions」にする
2. Actions タブで「pages」を選び、Run workflow を押す

注意:

- 非公開のリポジトリで GitHub Pages を使うには、有料のプランが必要です。また、公開したページは誰でも見られます。

## ライセンスと、配信するもの

このリポジトリのコードは MIT License です（[LICENSE](LICENSE)）。公開するページ（`dist/`）には、次の第三者のソフトウェアが含まれます。いずれも、それぞれのライセンスに従います。

| もの | ライセンス | ソース |
| --- | --- | --- |
| unkernel の SDK とカーネル（`vendor/unkernel/`） | MIT（SDK）、GPL-2.0-only（Linux カーネル） | <https://github.com/pithings/unkernel>（`package.json` の版） |
| Debian 13 のイメージ（`debian.erofs`） | 各パッケージのライセンス（DFSG に適合） | <https://github.com/pithings/unkernel/releases>、<https://sources.debian.org/> |
| ROS 2 Jazzy と依存パッケージ（`ros.erofs.*`、RoboStack / conda-forge） | 各パッケージのライセンス（主に Apache-2.0、BSD など） | <https://robostack.github.io/>、<https://conda-forge.org/> |
| xterm.js（`vendor/xterm/`） | MIT | <https://github.com/xtermjs/xterm.js> |

## 経緯

もともとは、unkernel で ROS 2 が動くかを検証した作業の一部です。apt で入れる方法、ゲストの外のノードとの通信（rmw_zenoh）、CPU 数による速さの違いなどの検証結果は、元の検証の記録にあります。
