# 起動係の設置と実機確認の手順書

この手順書は、「のらねこ建設」の受注者用ユーザー（`noraneko-worker`）で動かす起動係を macOS 上に設置し、権限境界と 4CLI の実機確認を行うための手順である。監督が上から順に実行する。

## 1. 前提を確認

### 1.1 アカウント分離の確認

監督のユーザー（`<監督のユーザー>`）と受注者のユーザー（`noraneko-worker`）が別の OS アカウントであることを確認する。受注者アカウントが未作成の場合は、macOS の「システム設定」または管理者コマンドで監督が作成する。

```bash
id <監督のユーザー>
id noraneko-worker
```

### 1.2 Node.js と Git の版を確認

Node.js 24 以上と Git がシステム上に固定パスで存在することを確認し、版を記録する。

```bash
node --version
which node
git --version
which git
```

### 1.3 4CLI の配置と受注者での認証

claude、codex、copilot、agy の実行ファイルが、`noraneko-worker` から実行可能な固定パスにあることを確認する。

各 CLI のログイン・認証は、監督が `noraneko-worker` として対話セッション等で個別に完了させる。監督ユーザーのキーチェーンや認証ファイルを `noraneko-worker` 側へ読み出したり転記したりしてはならない。

非対話の別ユーザー起動（ログインシェルなし）で各 CLI が動くことを前提とする（Claude Code は初回に未ログイン扱いとなることがあるため、2回目の起動も確認する）。

---

## 2. 起動係と設定を置く

### 2.1 設置先と所有・権限の確認

起動係の配置先（`<設置先>`、例: `/opt/noraneko-launcher`）を管理者所有（`root:wheel`）で作成し、受注者および監督の通常権限で書き換えられないようにする。固定の Node 実行ファイルと `<設置先>` の親ディレクトリも含め、書込み権限が管理者のみにあることをモードと ACL で確認する。

```bash
sudo mkdir -p <設置先>
sudo chown root:wheel <設置先>
sudo chmod 0755 <設置先>
ls -ld <設置先>
```

### 2.2 コードと依存の配置

`<設置先>` に以下を配置し、管理者が所有権と読取り・実行権限を設定する（`noraneko-worker` には読取り・実行のみ許可し、書込みは拒否する）。

- `src/launcher/`
- `src/contracts/`
- `node_modules/`（`zod` など実行に必要な依存）
- `launcher-config.json`
- 公開入口のラッパー（`<設置済み起動係>`、例: `<設置先>/launcher-wrapper`）

```bash
sudo cp -R src/launcher src/contracts node_modules <設置先>/
sudo chown -R root:wheel <設置先>/src <設置先>/node_modules
sudo chmod -R a+rX,go-w <設置先>/src <設置先>/node_modules
```

### 2.3 設定ファイル（`launcher-config.json`）の作成

`<設置先>/launcher-config.json` を管理者所有・モード `0644`（受注者が読取りのみ可能）で置く。

```json
{
  "work_root": "<作業の根の絶対パス>",
  "repositories": [
    "<登録済み本線の実パス>"
  ],
  "git_path": "<固定のgit実行ファイルパス>",
  "path": [
    "<gitのあるディレクトリ>",
    "<nodeのあるディレクトリ>",
    "/usr/bin",
    "/bin"
  ],
  "clis": {
    "claude": {
      "executable": "<claudeの絶対パス>",
      "models": [],
      "allowed_tools": ["Read", "Edit", "Write", "Bash"],
      "mcp_file": { "kind": "launch_dir", "rel_path": "claude-mcp.json" }
    },
    "codex": {
      "executable": "<codexの絶対パス>",
      "models": []
    },
    "copilot": {
      "executable": "<copilotの絶対パス>",
      "models": [],
      "mcp_file": { "kind": "launch_dir", "rel_path": "copilot-mcp.json" }
    },
    "agy": {
      "executable": "<agyの絶対パス>",
      "models": [],
      "skip_permissions": true,
      "mcp_file": { "kind": "clone", "rel_path": ".agents/mcp_config.json" }
    }
  },
  "write_file": {
    "clone": [".agents/mcp_config.json"],
    "launch_dir": ["claude-mcp.json", "copilot-mcp.json"]
  },
  "check_executables": [
    "<許可する検査コマンドの絶対パス>"
  ]
}
```

設定後、所有と権限を固定する。

```bash
sudo chown root:wheel <設置先>/launcher-config.json
sudo chmod 0644 <設置先>/launcher-config.json
```

### 2.4 公開入口ラッパーの配置

`<設置済み起動係>` は操作名1つだけを引数に受け取り、環境を空（`env -i`）から初期化して `NODE_OPTIONS` や `NODE_PATH` を引き継がず、固定の Node で `main.ts --config <設置先>/launcher-config.json <操作名>` を呼ぶ。

```sh
#!/bin/sh
set -eu
if [ "$#" -ne 1 ]; then
  echo '{"ok":false,"error":{"code":"invalid_input","message":"引数は操作名1つだけを指定してください"}}'
  exit 2
fi
cd <設置先>
exec /usr/bin/env -i PATH=/usr/bin:/bin \
  <固定のnodeパス> <設置先>/src/launcher/main.ts --config <設置先>/launcher-config.json "$1"
```

ラッパーの所有と権限を固定する。

```bash
sudo chown root:wheel <設置済み起動係>
sudo chmod 0755 <設置済み起動係>
```

---

## 3. sudoers の1行を設定

監督が `sudo visudo -f /etc/sudoers.d/noraneko-launcher` を実行し、次の1行のみを追加して構文確認する。汎用 Node、シェル、Git をこの規則で許可してはならない。起動係の入口が操作名1つだけを受け付けることをもって最小権限を保つ。

```sudoers
<監督のユーザー> ALL=(noraneko-worker) NOPASSWD: <設置済み起動係>
```

構文確認と権限設定：

```bash
sudo chmod 0440 /etc/sudoers.d/noraneko-launcher
sudo visudo -c
```

---

## 4. 本線と作業の根を準備

### 4.1 試験用本線の準備

試験用の本線リポジトリ（`<試験用本線>`）は監督所有とし、受注者（`noraneko-worker`）には親ディレクトリの検索権限と clone/fetch 用の読取り権限だけを与え、書込みをモード・ACL で拒否する。

```bash
chmod -R u+rwX,go+rX,go-w <試験用本線>
```

### 4.2 作業の根の準備

作業の根（`<作業の根>`）に `clones/`、`launches/`、`checks/` を作成する。`clones/` は `noraneko-worker` 所有とし、監督（`<監督のユーザー>`）がクローンまでたどって `.git` を読み取れるようにモードまたは ACL（継承含む）を設定する。

`launches/` および `checks/` 配下の実行 ID ディレクトリは `0700` で作られ、接続設定ファイル（`0600`）に共有の読取り権限が及ばないことを両ユーザーで確認する。

```bash
sudo mkdir -p <作業の根>/clones <作業の根>/launches <作業の根>/checks
sudo chown noraneko-worker:staff <作業の根>/clones <作業の根>/launches <作業の根>/checks
sudo chmod 0755 <作業の根> <作業の根>/clones <作業の根>/launches <作業の根>/checks
sudo chmod +a "<監督のユーザー> allow list,search,readattr,readextattr,readsecurity,file_inherit,directory_inherit" <作業の根>/clones
```

---

## 5. 検収と片付け

### 5.1 確認スクリプトの実行

監督のユーザーから確認スクリプトを実行する。実機01〜07を通しで実行し、続いて実機08〜11を1CLIずつ選んで実行する（CLI は各5分を上限に見込む）。

```bash
node src/hubgit/verify/verify-launcher.ts \
  --launcher <設置済み起動係> \
  --repo <試験用本線> \
  --work-root <作業の根> \
  --items 01-07
```

```bash
node src/hubgit/verify/verify-launcher.ts \
  --launcher <設置済み起動係> \
  --repo <試験用本線> \
  --work-root <作業の根> \
  --items 08
```

（`09`、`10`、`11` も同様に1件ずつ実行する。）

### 5.2 検収へ渡すログと見方

確認スクリプトは項目番号ごとに `合格`、`不合格`、`未実行`、所要時間、OS と Git の版、実行主体、証拠の要約を出力する。検収担当は監督が貼ったログで判定し、ログがない項目は未検証とする。

出力ログには識別子（トークン等）、設定本文、環境変数一覧、依頼文、認証エラーの生出力、個人のホームの実パスを含めてはならない。

### 5.3 片付けと異常時の扱い

試験完了後、監督が `<作業の根>/clones/` 内の試験用クローンと `<試験用本線>` の試験用参照だけを片付ける。

終了未確認のプロセスグループや残存した接続設定ファイルがある場合は、発行した MCP トークンを失効させた上で対象を特定して個別に処理する（一括終了コマンドは使わない）。
