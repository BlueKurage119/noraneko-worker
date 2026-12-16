# 起動係の設置と実機確認の手順書

この手順書は、「のらねこ建設」の受注者用ユーザー（`noraneko-worker`）で動かす起動係を macOS 上に設置し、権限境界と 4CLI の実機確認を行うための手順である。監督が上から順に実行する。

---

## 0. 環境変数の一括設定

所要の目安: 約 1 分

まず、このブランチを取り出したディレクトリへ移動し、以下の環境変数をまとめて設定する。以降の手順はすべてこの環境変数を使う。環境に合わせて値を変える場合も、この節だけを書き換える。

複数行のコマンドをまとめて貼ると、途中の1行が失敗しても後続が流れて気づきにくい。各ブロックを貼った後、エラーが出ていないことを確かめてから次へ進む。

```bash
export NRK_SUPERVISOR="$(id -un)"
export NRK_WORKER="noraneko-worker"
export NRK_INSTALL_DIR="/opt/noraneko-launcher"
export NRK_LAUNCHER="$NRK_INSTALL_DIR/launcher-wrapper"
export NRK_WORK_ROOT="/opt/noraneko-work"
export NRK_MIRRORS="$NRK_WORK_ROOT/mirrors"
export NRK_TEST_REPO="/opt/noraneko-test-repo"
export NRK_TEST_MIRROR="$NRK_MIRRORS/noraneko-test-repo.git"
export NRK_NODE="$(command -v node)"
export NRK_GIT="$(command -v git)"
export NRK_BRANCH_CHECKOUT="$(pwd)"
```

`NRK_NODE` と `NRK_GIT` は、監督の通常の権限で書き換えられない場所（例：`/usr/local/bin`、`/opt/homebrew/bin` のうち管理者所有のもの）を指すこと。ホームディレクトリの下（バージョン管理ツールの入れ先など）を指す場合は、管理者所有の場所に入れた Node を指定し直す。次のコマンドで所有者が `root` 又は管理者であることを確かめる。

```bash
ls -lde "$NRK_NODE" "$NRK_GIT"
ls -ldeL "$NRK_NODE" "$NRK_GIT"
ls -lde "$(dirname "$NRK_NODE")" "$(dirname "$NRK_GIT")"
```

---

## 1. 前提を確認

所要の目安: 約 3 分（CLI の初回認証を除く）

### 1.1 アカウント分離の確認

監督のユーザーと受注者のユーザーが別の OS アカウントであることを確認する。受注者アカウントが未作成の場合は、macOS の「システム設定」または管理者コマンドで監督が作成する。

```bash
id "$NRK_SUPERVISOR"
id "$NRK_WORKER"
```

### 1.2 Node.js と Git の版を確認

Node.js 24 以上と Git がシステム上に固定パスで存在することを確認する。

```bash
"$NRK_NODE" --version
printf '%s\n' "$NRK_NODE"
"$NRK_GIT" --version
printf '%s\n' "$NRK_GIT"
```

### 1.3 4CLI の配置と受注者での認証

claude、codex、copilot、agy の実行ファイルが、`"$NRK_WORKER"` から実行可能な固定パスにあることを確認する。

```bash
sudo -u "$NRK_WORKER" /bin/zsh -lc 'for c in claude codex copilot agy; do printf "%s: " "$c"; command -v "$c"; done'
```

各 CLI のログイン・認証は、監督が `"$NRK_WORKER"` として対話セッション等で個別に完了させる。監督ユーザーのキーチェーンや認証ファイルを `"$NRK_WORKER"` 側へ読み出したり転記したりしてはならない。

非対話の別ユーザー起動（ログインシェルなし）で各 CLI が動くことを前提とする（Claude Code は初回に未ログイン扱いとなることがあるため、2回目の起動も確認する）。

---

## 2. 起動係と設定を置く

所要の目安: 約 3 分

### 2.1 設置先と依存の準備

確認スクリプトを実行するため、取り出し場所で `npm ci` を済ませておく。続いて設置先を管理者所有（`root:wheel`）で作成する。固定の Node 実行ファイルと設置先の親ディレクトリも含め、書込み権限が管理者のみにあることをモードと ACL で確認する。

```bash
cd "$NRK_BRANCH_CHECKOUT"
npm ci

sudo mkdir -p "$NRK_INSTALL_DIR"
sudo chown root:wheel "$NRK_INSTALL_DIR"
sudo chmod 0755 "$NRK_INSTALL_DIR"
ls -lde "$NRK_INSTALL_DIR" "$(dirname "$NRK_INSTALL_DIR")"
ls -lde "$NRK_NODE" "$(dirname "$NRK_NODE")"
ls -ldeL "$NRK_NODE"
```

### 2.2 コードと依存の配置

設置先に `src/launcher/`、`src/contracts/`、`node_modules/` を配置し、管理者が所有権と読取り・実行権限を設定する（`"$NRK_WORKER"` には読取り・実行のみ許可し、書込みは拒否する）。

```bash
sudo mkdir -p "$NRK_INSTALL_DIR/src"
sudo cp -R "$NRK_BRANCH_CHECKOUT/src/launcher" "$NRK_BRANCH_CHECKOUT/src/contracts" "$NRK_INSTALL_DIR/src/"
sudo cp -R "$NRK_BRANCH_CHECKOUT/node_modules" "$NRK_INSTALL_DIR/"
sudo chown -R root:wheel "$NRK_INSTALL_DIR/src" "$NRK_INSTALL_DIR/node_modules"
sudo chmod -R a+rX,go-w "$NRK_INSTALL_DIR/src" "$NRK_INSTALL_DIR/node_modules"
ls "$NRK_INSTALL_DIR/src"   # launcher と contracts の2つが出ること
```

### 2.3 設定ファイル（`launcher-config.json`）の作成

受注者として `command -v` で 4CLI の絶対パスを取得し、環境変数から `launcher-config.json` を生成する。

```bash
NRK_CLI_CLAUDE="$(sudo -u "$NRK_WORKER" /bin/zsh -lc 'command -v claude')"
NRK_CLI_CODEX="$(sudo -u "$NRK_WORKER" /bin/zsh -lc 'command -v codex')"
NRK_CLI_COPILOT="$(sudo -u "$NRK_WORKER" /bin/zsh -lc 'command -v copilot')"
NRK_CLI_AGY="$(sudo -u "$NRK_WORKER" /bin/zsh -lc 'command -v agy')"
export NRK_CLI_CLAUDE NRK_CLI_CODEX NRK_CLI_COPILOT NRK_CLI_AGY

"$NRK_NODE" -e '
const path = require("node:path");
const uniq = (xs) => [...new Set(xs.filter(Boolean))];
const cfg = {
  work_root: process.env.NRK_WORK_ROOT,
  mirrors: [
    {
      mirror_path: process.env.NRK_TEST_MIRROR,
      source_repo_path: process.env.NRK_TEST_REPO,
    },
  ],
  git_path: process.env.NRK_GIT,
  path: uniq([
    path.dirname(process.env.NRK_GIT),
    path.dirname(process.env.NRK_NODE),
    "/usr/bin",
    "/bin",
  ]),
  clis: {
    claude: {
      executable: process.env.NRK_CLI_CLAUDE,
      models: [],
      allowed_tools: ["Read", "Edit", "Write", "Bash"],
      mcp_file: { kind: "launch_dir", rel_path: "claude-mcp.json" },
    },
    codex: {
      executable: process.env.NRK_CLI_CODEX,
      models: [],
    },
    copilot: {
      executable: process.env.NRK_CLI_COPILOT,
      models: [],
      mcp_file: { kind: "launch_dir", rel_path: "copilot-mcp.json" },
    },
    agy: {
      executable: process.env.NRK_CLI_AGY,
      models: [],
      skip_permissions: true,
      mcp_file: { kind: "clone", rel_path: ".agents/mcp_config.json" },
    },
  },
  write_file: {
    clone: [".agents/mcp_config.json"],
    launch_dir: ["claude-mcp.json", "copilot-mcp.json"],
  },
  check_executables: [process.env.NRK_GIT],
};
process.stdout.write(JSON.stringify(cfg, null, 2) + "\n");
' | sudo tee "$NRK_INSTALL_DIR/launcher-config.json" >/dev/null

sudo chown root:wheel "$NRK_INSTALL_DIR/launcher-config.json"
sudo chmod 0644 "$NRK_INSTALL_DIR/launcher-config.json"
```

### 2.4 公開入口ラッパーの配置

ラッパーは操作名1つだけを引数に受け取り、環境を空（`env -i`）から初期化して `NODE_OPTIONS` や `NODE_PATH` を引き継がず、固定の Node で `main.ts --config "$NRK_INSTALL_DIR/launcher-config.json" "$1"` を呼ぶ。

```bash
cat <<EOF | sudo tee "$NRK_LAUNCHER" >/dev/null
#!/bin/sh
set -eu
if [ "\$#" -ne 1 ]; then
  echo '{"ok":false,"error":{"code":"invalid_input","message":"引数は操作名1つだけを指定してください"}}'
  exit 2
fi
cd "$NRK_INSTALL_DIR"
exec /usr/bin/env -i PATH=/usr/bin:/bin \\
  "$NRK_NODE" "$NRK_INSTALL_DIR/src/launcher/main.ts" --config "$NRK_INSTALL_DIR/launcher-config.json" "\$1"
EOF

sudo chown root:wheel "$NRK_LAUNCHER"
sudo chmod 0755 "$NRK_LAUNCHER"
```

---

## 3. sudoers の1行を設定

所要の目安: 約 1 分

一時ファイルに1行を書き、`visudo -cf` で構文が通ったものだけを `/etc/sudoers.d/noraneko-launcher` に置く（書式の誤りで sudo そのものが使えなくなるのを防ぐため）。`visudo -cf` が `parsed OK` を出さなければ、置かずに止めて、その出力を貼る。汎用 Node、シェル、Git をこの規則で許可してはならない。起動係の入口が操作名1つだけを受け付けることをもって最小権限を保つ。

```bash
NRK_SUDOERS_TMP="$(mktemp)"
printf '%s ALL=(%s) NOPASSWD: %s\n' "$NRK_SUPERVISOR" "$NRK_WORKER" "$NRK_LAUNCHER" > "$NRK_SUDOERS_TMP"
cat "$NRK_SUDOERS_TMP"
sudo visudo -cf "$NRK_SUDOERS_TMP" && sudo install -m 0440 -o root -g wheel "$NRK_SUDOERS_TMP" /etc/sudoers.d/noraneko-launcher
rm -f "$NRK_SUDOERS_TMP"
sudo visudo -c
```

---

## 4. 本線と作業の根を準備

所要の目安: 約 2 分

### 4.1 試験用本線の作成と権限設定

空のリポジトリを作り、`main` に `AGENTS.md` を1つ置いて初期コミットを作成する。試験用本線は監督所有とし、受注者からは読めず書けない権限にし、受注者は写し（4.2節）から読む。

```bash
sudo mkdir -p "$NRK_TEST_REPO"
sudo chown "${NRK_SUPERVISOR}:staff" "$NRK_TEST_REPO"
"$NRK_GIT" -C "$NRK_TEST_REPO" init -b main
cp "$NRK_BRANCH_CHECKOUT/AGENTS.md" "$NRK_TEST_REPO/AGENTS.md"
"$NRK_GIT" -C "$NRK_TEST_REPO" add AGENTS.md
"$NRK_GIT" -C "$NRK_TEST_REPO" -c user.name="Verify Supervisor" -c user.email="supervisor@example.com" commit -m "init: 試験用本線の初期コミット"
chmod -R go-rwx "$NRK_TEST_REPO"
sudo -u "$NRK_WORKER" /bin/ls "$NRK_TEST_REPO"; printf 'exit=%s\n' "$?"
```

最後のコマンドで `exit=0` 以外が表示されることを確かめる。

### 4.2 作業の根の準備

作業の根に `mirrors/`、`clones/`、`launches/`、`checks/` を作成する。`mirrors/` は本線の写し（bare）の置き場で、監督の所有・0755 とする（受注者は読めるが書けない。グループに書込みを与えない）。写しそのものは、ハブ（又は確認スクリプト）が監督のユーザーで作る。`clones/` は `"$NRK_WORKER"` 所有とし、監督がクローンまでたどって `.git` を読み取れるように ACL（継承含む）を設定する。

起動係はクローンのディレクトリを 0755 で作り、Git が作るファイルは sudo の既定の umask（022）で他者に読める。ACL の `read` は、umask が狭い環境でも監督がハッシュ指定の fetch でクローンの `.git` の中を読めるようにするための保険である。

`launches/` および `checks/` 配下の実行 ID ディレクトリは `0700` で作られ、接続設定ファイル（`0600`）に共有の読取り権限が及ばないことを前提とする。

```bash
sudo mkdir -p "$NRK_MIRRORS"
sudo chown "${NRK_SUPERVISOR}:staff" "$NRK_MIRRORS"
sudo chmod 0755 "$NRK_MIRRORS"
ls -lde "$NRK_MIRRORS"

sudo mkdir -p "$NRK_WORK_ROOT/clones" "$NRK_WORK_ROOT/launches" "$NRK_WORK_ROOT/checks"
sudo chown "${NRK_WORKER}:staff" "$NRK_WORK_ROOT/clones" "$NRK_WORK_ROOT/launches" "$NRK_WORK_ROOT/checks"
sudo chmod 0755 "$NRK_WORK_ROOT" "$NRK_WORK_ROOT/clones"
sudo chmod 0700 "$NRK_WORK_ROOT/launches" "$NRK_WORK_ROOT/checks"
sudo chmod +a "$NRK_SUPERVISOR allow list,search,read,readattr,readextattr,readsecurity,file_inherit,directory_inherit" "$NRK_WORK_ROOT/clones"
ls -lde "$NRK_WORK_ROOT/launches" "$NRK_WORK_ROOT/checks"
```

---

## 5. 確認スクリプトの実行と検収

### 5.1 確認スクリプトの実行

このブランチの取り出し場所（`"$NRK_BRANCH_CHECKOUT"`）で `npm ci` 済みであることを確認した上で、監督のユーザーから実行する。実機02〜05 等では受注者として直接コマンドを実行するため、途中で監督の sudo パスワードを求められることがある。

実機01〜07、12、13 の一括実行（所要の目安: 約 5〜10 分）：

```bash
cd "$NRK_BRANCH_CHECKOUT"
"$NRK_NODE" src/hubgit/verify/verify-launcher.ts \
  --launcher "$NRK_LAUNCHER" \
  --repo "$NRK_TEST_REPO" \
  --mirror "$NRK_TEST_MIRROR" \
  --work-root "$NRK_WORK_ROOT" \
  --git "$NRK_GIT" \
  --worker-user "$NRK_WORKER" \
  --kill-cli claude \
  --items 01-07,12,13
```

実機08〜11 は 1 件ずつ実行する（各所要の目安: 約 1〜5 分、上限 5 分）：

```bash
cd "$NRK_BRANCH_CHECKOUT"
"$NRK_NODE" src/hubgit/verify/verify-launcher.ts \
  --launcher "$NRK_LAUNCHER" \
  --repo "$NRK_TEST_REPO" \
  --mirror "$NRK_TEST_MIRROR" \
  --work-root "$NRK_WORK_ROOT" \
  --git "$NRK_GIT" \
  --worker-user "$NRK_WORKER" \
  --items 08
```

（`09`、`10` も `--items` を変えて 1 件ずつ実行する。`11`（agy）は、2.3節の設定で `clis.agy.skip_permissions` を `true` にしているため、`--items 11 --agy-skip-permissions` とする。設定を `false` にした場合はこの引数を付けない。）

不合格の行には、起動係が拒否したときの失敗区分（例：`失敗区分=invalid_input`）と、CLI の標準エラーの末尾（トークンとパスは伏せ字）が出る。

### 5.2 貼ってほしいログ

検収へ渡すため、確認スクリプトの標準出力の全行（冒頭の環境行、項目ごとの 1 行、最後の「合格 n／不合格 n／未実行 n」の集計行）を貼ること。

それ以外の設置コマンドの出力は、失敗したときだけ、その失敗した部分を貼ること。貼る前にトークンや個人のホームの実パスが含まれていないか確認すること。

---

## 6. 置き直しの手順

所要の目安: 約 1 分

実機確認の後に起動係のコード（`src/launcher/`、`src/contracts/`）や依存が直ったときは、設置先のコードを入れ替える。sudoers と `launcher-config.json` は、設定仕様が変わらなければ触らない。

### 6.0 ハブと起動係を切り替える順序

ハブが動いているときに起動係を置き直す場合は、次の順序を守る。古いハブと新しい起動係を組み合わせない（古いハブは新しい起動係の `clone-status` の応答を拒否し、納品が止まる）。

1. 今のハブを止める。

   ```bash
   node src/hub/main.ts stop
   ```

2. ハブが止まったことを確かめる（運転状態が停止になり、稼働中の担当がないこと）。

   ```bash
   node src/hub/main.ts status
   ```

3. 下の手順で起動係を置き直す。
4. 新しい版のハブを起動する（台帳が版4に移る）。

   ```bash
   node src/hub/main.ts
   ```

順序を誤って、新しいハブを古い起動係で動かした場合は、作業クローンの破棄は保留にならずに止まり、監督宛てに1回だけ知らせが出る。置き直してハブを起動し直せば、止めていた分は通常の検査から処理される。

### 6.1 置き直しの手順

```bash
sudo rm -rf "$NRK_INSTALL_DIR/src" "$NRK_INSTALL_DIR/node_modules"
sudo mkdir -p "$NRK_INSTALL_DIR/src"
sudo cp -R "$NRK_BRANCH_CHECKOUT/src/launcher" "$NRK_BRANCH_CHECKOUT/src/contracts" "$NRK_INSTALL_DIR/src/"
sudo cp -R "$NRK_BRANCH_CHECKOUT/node_modules" "$NRK_INSTALL_DIR/"
sudo chown -R root:wheel "$NRK_INSTALL_DIR/src" "$NRK_INSTALL_DIR/node_modules"
sudo chmod -R a+rX,go-w "$NRK_INSTALL_DIR/src" "$NRK_INSTALL_DIR/node_modules"

printf '{}' | sudo -n -u "$NRK_WORKER" "$NRK_LAUNCHER" unknown-op; printf 'exit=%s\n' "$?"
```

最後のコマンドで `exit=2` が表示されることを確かめる。

新しい操作が入ったことの確かめ（作業クローンの一覧の問合せ。`"ok":true` が返ること）。この問合せは起動係の設定を読むので、`launcher-config.json` が今の形（`mirrors` を持つ）でないと `{"code":"internal","message":"設定ファイルの形式が不正です"}` になる。そのときは置き直しの失敗ではない。設定を今の形にしてから確かめる（実機確認のスクリプトでは、設定を試験用の形に書き換えた後の段で確かめる）：

```bash
printf '{"kind":"clones"}' | sudo -n -u "$NRK_WORKER" "$NRK_LAUNCHER" list
```

---

## 7. 直しの後のやり直しの目安

直した箇所に応じて、やり直す実機項目を以下に絞る。

- **(a) やり直し不要**：`src/launcher/` と `src/contracts/` のうち起動係が使う部分・設定ファイル・ラッパーに触れない直し（例：`src/hubgit/` のうち取込み以外、手順書、テストだけ）。
- **(b) 実機01〜07、12、13 のみやり直し（08〜11 は不要）**：起動係のコードに触れたが、`launch-cli` と CLI の引数の組立て（config の `clis`、引数の検証関数、環境の組立て、プロセスグループ）に触れない直し。
- **(c) 実機08〜11 もやり直し**：`launch-cli`・CLI の引数・環境の組立て・プロセスグループに触れた直し。
- **(d) 実機06 をやり直し**：`src/hubgit/` の `fetchDelivery` 等に触れた直し。

---

## 8. 片付けの手順

所要の目安: 約 1 分

試験完了後、試験用のクローンと試験用本線の使い捨て参照だけを消す。自分が起動していないプロセスを一括終了するコマンド（`pkill node` 等）は実行しない。

```bash
find "$NRK_WORK_ROOT/clones" -maxdepth 1 -name 'verify-*' -exec sudo rm -rf {} +

"$NRK_GIT" -C "$NRK_TEST_REPO" for-each-ref --format='%(refname)' 'refs/heads/verify-*' refs/noraneko/ | while IFS= read -r ref; do "$NRK_GIT" -C "$NRK_TEST_REPO" update-ref -d "$ref"; done

"$NRK_GIT" -C "$NRK_TEST_MIRROR" for-each-ref --format='%(refname)' 'refs/heads/noraneko/NRK-99*' 'refs/noraneko/checks/NRK-99*' | while IFS= read -r ref; do "$NRK_GIT" -C "$NRK_TEST_MIRROR" -c core.sharedRepository=0644 update-ref -d "$ref"; done
```

終了未確認のプロセスグループや残存した接続設定ファイルがある場合は、発行した MCP トークンを失効させた上で対象を特定して個別に処理する。
