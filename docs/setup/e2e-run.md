# Issue 5 通し確認の手順書

この手順書は、「のらねこ建設」の通常ルート 1 件を実際の 4 CLI（統括：Claude Code、設計：Codex、製造：AGY、検収：Copilot）で起票から完了まで通し、受け入れ条件（M-01〜M-08）と証拠を採取するための監督向け手順である。

---

## 1. 前提と変数

Issue 3 の[設置手順](launcher-setup.md)と[実機記録](../poc/issue-3-machine-check.md)に従い、起動係の設置と 4 CLI の受注者側認証が完了していることを前提とする。受注者ユーザーの認証ファイルやキーチェーンは一切読み出さず、転記もしない。

### 1.1 環境変数の設定

監督の端末（zsh または bash）で、1 行ずつ実行する。

```sh
export NRK_SUPERVISOR="$(id -un)"
export NRK_WORKER="noraneko-worker"
export NRK_INSTALL_DIR="/opt/noraneko-launcher"
export NRK_LAUNCHER="${NRK_INSTALL_DIR}/launcher-wrapper"
export NRK_WORK_ROOT="/opt/noraneko-work-e2e"
export NRK_TEST_REPO="/opt/noraneko-test-repo-e2e"
export NRK_NODE="$(command -v node)"
export NRK_GIT="$(command -v git)"
export NRK_COPILOT_MODEL="NRKCopilotWorkers/claude-opus-5-5"
export NORANEKO_HOME_DIR="/opt/noraneko-hub-e2e"
```

- `NRK_COPILOT_MODEL` に指定した `NRKCopilotWorkers/claude-opus-5-5` は、実機10（モデル指定つき）で動作を確認するまでは「未確認」として扱う。
- 既存の検証領域と作業番号・起動 ID が衝突しないよう、試行ごとに `NORANEKO_HOME_DIR`・`NRK_WORK_ROOT`・`NRK_TEST_REPO` を分ける。

### 1.2 版と認証の確認

`sudo` を伴う操作はすべて監督が実行する。

```sh
"$NRK_NODE" --version
"$NRK_GIT" --version
sudo -u "$NRK_WORKER" /bin/zsh -lc 'for c in claude codex copilot agy; do printf "%s: %s " "$c" "$(command -v "$c")"; "$c" --version 2>&1 | head -n 1; done'
```

### 1.3 起動係設定への追記と実機10（モデル指定つき）の再実行

監督が設置済みの `${NRK_INSTALL_DIR}/launcher-config.json` を編集する（`sudo` を使用。起動係は操作ごとに設定を読むため、ラッパーの置き直しは不要）。

1. `work_root` をハブ側の `worker_runtime.work_root`（`"$NRK_WORK_ROOT"`）と同じ領域にそろえる。
2. `write_file.launch_dir` の配列に `"brief.json"` を追加する。
3. `clis.copilot.models` の配列に `"$NRK_COPILOT_MODEL"` の値（例：`NRKCopilotWorkers/claude-opus-5-5`）を追加する。
4. 検査で `node` 等を使う場合は、`check_executables` の配列に `"$NRK_NODE"` の実パスを追加する。
5. 後述 2.1 で作成した試験用本線の実パスを `repositories` に追加する。

試験用本線の作成後、起票前にモデル指定つきの実機10を実行し、登録したモデル名で Copilot が動作することを確認する（M-08）。失敗時に標準エラーの末尾を記録へ貼る場合は、トークン・API 鍵・合言葉・個人パス等が含まれないことを事前に確認し、必要に応じて伏せ字にすること。

```sh
"$NRK_NODE" src/hubgit/verify/verify-launcher.ts --launcher "$NRK_LAUNCHER" --repo "$NRK_TEST_REPO" --work-root "$NRK_WORK_ROOT" --git "$NRK_GIT" --worker-user "$NRK_WORKER" --items 10 --copilot-model "$NRK_COPILOT_MODEL"
```

---

## 2. 試験領域

### 2.1 試験用本線の作成と初期コミット（監督の操作）

空のリポジトリを作成し、照合用の `AGENTS.md` を含む初期コミットを `main` に置く。受注者から書き込めない権限（所有者は監督、グループ・その他は読取りと実行のみ）を整える。

```sh
sudo mkdir -p "$NRK_TEST_REPO"
sudo chown "${NRK_SUPERVISOR}:staff" "$NRK_TEST_REPO"
chmod 0755 "$NRK_TEST_REPO"
"$NRK_GIT" -C "$NRK_TEST_REPO" init -b main
"$NRK_GIT" -C "$NRK_TEST_REPO" config user.name "$NRK_SUPERVISOR"
"$NRK_GIT" -C "$NRK_TEST_REPO" config user.email "supervisor@example.invalid"
cp AGENTS.md "${NRK_TEST_REPO}/AGENTS.md"
printf '%s\n' '{"name":"e2e-sample","private":true}' > "${NRK_TEST_REPO}/package.json"
"$NRK_GIT" -C "$NRK_TEST_REPO" add AGENTS.md package.json
"$NRK_GIT" -C "$NRK_TEST_REPO" commit -m "初期コミット"
```

### 2.2 作業の根・ハブ領域の作成（監督の操作）

```sh
sudo mkdir -p "${NRK_WORK_ROOT}/clones" "${NRK_WORK_ROOT}/launches"
sudo chown -R "${NRK_WORKER}:staff" "$NRK_WORK_ROOT"
sudo chmod 0755 "$NRK_WORK_ROOT" "${NRK_WORK_ROOT}/clones" "${NRK_WORK_ROOT}/launches"
sudo mkdir -p "$NORANEKO_HOME_DIR"
sudo chown "${NRK_SUPERVISOR}:staff" "$NORANEKO_HOME_DIR"
chmod 0700 "$NORANEKO_HOME_DIR"
```

### 2.3 設定ファイルと統括 MCP 設定の作成

`$NORANEKO_HOME_DIR/hub-config.json`（権限 `0600`）を作成する。個人パスを含めず、環境変数から物理 1 行のコマンドで生成する（`worker_runtime.work_root` は 1.3 で設定した起動係の `work_root` と同じ領域を指定する）。検査コマンドには対象コミットの成果物を実際に検証する必須項目を 1 つ以上登録する。

```sh
NRK_WORKER_HOME="$(sudo -u "$NRK_WORKER" /bin/zsh -lc 'printf "%s" "$HOME"')"
export NRK_WORKER_HOME
"$NRK_NODE" -e 'const fs=require("node:fs"),path=require("node:path");const cfg={mcp_port:47100,ui_port:47101,launcher_command:process.env.NRK_LAUNCHER,worker_user:process.env.NRK_WORKER,launch_timeout_ms:300000,return_limit:3,model_table:[{cli:"codex",model:"default",model_vendor:"openai"},{cli:"agy",model:"default",model_vendor:"google"},{cli:"copilot",model:process.env.NRK_COPILOT_MODEL,model_vendor:"anthropic"}],projects:[{name:"e2e-demo",repo_path:process.env.NRK_TEST_REPO,default_base_branch:"main",supervisor_git:{name:process.env.NRK_SUPERVISOR,email:"supervisor@example.invalid"},checks:[{name:"verify-deliverable",argv:[process.env.NRK_NODE,"-e","if(!require(\"node:fs\").existsSync(\"src/hello.js\"))process.exit(1);"],required:true,timeout_ms:10000}]}],worker_runtime:{work_root:process.env.NRK_WORK_ROOT,git_path:process.env.NRK_GIT,worker_home:process.env.NRK_WORKER_HOME,path:Array.from(new Set([path.dirname(process.env.NRK_NODE),path.dirname(process.env.NRK_GIT),"/usr/local/bin","/opt/homebrew/bin","/usr/bin","/bin"])),claude_allowed_tools:["Read","Edit","Write","Bash"],agy_skip_permissions:true}};fs.writeFileSync(path.join(process.env.NORANEKO_HOME_DIR,"hub-config.json"),JSON.stringify(cfg,null,2)+"\n",{mode:0o600});'
chmod 0600 "${NORANEKO_HOME_DIR}/hub-config.json"
```

統括用 MCP 設定 `${NORANEKO_HOME_DIR}/orchestrator-mcp.json`（権限 `0600`）を作成する。秘密値は環境変数参照で記述する。

```sh
printf '%s\n' '{"mcpServers":{"hub":{"type":"http","url":"http://127.0.0.1:47100/mcp","headers":{"Authorization":"Bearer ${NRK_ORCHESTRATOR_TOKEN}"}}}}' > "${NORANEKO_HOME_DIR}/orchestrator-mcp.json"
chmod 0600 "${NORANEKO_HOME_DIR}/orchestrator-mcp.json"
```

---

## 3. 起動と通常ルート

### 3.1 ハブと統括セッションの起動

ハブ用の端末で、ハブを前景実行する。

```sh
NORANEKO_HOME_DIR="$NORANEKO_HOME_DIR" "$NRK_NODE" src/hub/main.ts
```

監督用の別端末で、シェルの展開トレースを止めてから統括の Claude Code セッションを起動する（1 行ずつ実行）。

```sh
set +x
NRK_ORCHESTRATOR_TOKEN="$(cat "${NORANEKO_HOME_DIR}/orchestrator-token")" claude --mcp-config "${NORANEKO_HOME_DIR}/orchestrator-mcp.json" --strict-mcp-config
```

- 対話操作：Claude Code 上で `/mcp` を実行し、`hub` サーバーが接続済みであることを確認する。

### 3.2 通常ルートの進行

統括セッションへプロジェクト名（`e2e-demo`）、題材、受け入れ条件を伝え、以下の順に進める。

1. **起票と編成**：統括が `post_contract` と `propose_roster`（設計：`codex` / `default` / `openai`、製造：`agy` / `default` / `google`、検収：`copilot` / `$NRK_COPILOT_MODEL` / `anthropic`）を実行する。
2. **設計と承認依頼**：設計担当（Codex）が自動起動して `register`・`claim_contract`・コミット・`submit_deliverable` を実行し、統括が `submit_approval_request` を実行する。
3. **判子（設計承認）と未認証拒否（M-03）**：
   - **M-03（未認証拒否・設計承認の前に実行）**：設計承認待ち（`awaiting_design_approval`）の状態で、ブラウザーから設計承認を行う**前に**、監督の端末で `NRK_UI_ORIGIN`（`http://127.0.0.1:47101`）と `NRK_APPROVAL_JSON` を設定し、実行前後の台帳の承認件数・状態を確認しつつ、受注者として Cookie なしで POST する（`sudo -n` では許可されないため、パスワードを求められる監督の操作 `sudo -u "$NRK_WORKER"` を用いる）。HTTP `401` と台帳の承認件数・状態が不変であることを照合する。

```sh
"$NRK_NODE" --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1], { readOnly: true }); try { console.log({ approvals: db.prepare("SELECT COUNT(*) AS cnt FROM approval_records").get(), tickets: db.prepare("SELECT work_no, state FROM tickets").all() }); } finally { db.close(); }' "${NORANEKO_HOME_DIR}/ledger.db"
sudo -u "$NRK_WORKER" -- curl -sS -o /dev/null -w "%{http_code}\n" -H "Origin: $NRK_UI_ORIGIN" -H "Content-Type: application/json" --data-binary "$NRK_APPROVAL_JSON" "${NRK_UI_ORIGIN}/api/stamps/design-approval"
"$NRK_NODE" --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1], { readOnly: true }); try { console.log({ approvals: db.prepare("SELECT COUNT(*) AS cnt FROM approval_records").get(), tickets: db.prepare("SELECT work_no, state FROM tickets").all() }); } finally { db.close(); }' "${NORANEKO_HOME_DIR}/ledger.db"
```

   - ブラウザー操作：M-03 の確認後、`http://127.0.0.1:47101/` を開き、`${NORANEKO_HOME_DIR}/passphrase` の内容でログインして設計承認を行う。
   - **M-06（Issue 2 A-06 再送確認）**：設計承認が成立し状態が `building` に進んだ後、ログイン済みの同一ブラウザーの開発者ツール（Network タブの再送など）で先ほどの承認 POST と同じ本文・同じ `idempotency_key` を再送し、同じ承認記録番号が返り、承認記録・承認遷移・製造起動が増えないことを確認する。
4. **製造・検査・検収**：製造担当（AGY）が納品すると自動で検査が走り、検収担当（Copilot）が起動する。
   - 自然な不合格が起きた場合は、統括が `decide_return` で製造へ差し戻し、新世代の製造・再検査・再検収を経て進める。
   - 自然な不合格が起きなかった場合は、実機記録に「未発生」と記し、隔離された自動試験 `Issue5-A-06` の結果を証拠とする。
5. **マージ可能宣言と手動マージ**：検収合格後、統括が `declare_mergeable` を実行する。監督が基底と合格版を照合し、`supervisor_git` の名義で通常の `git merge --no-ff` を実行する。

```sh
"$NRK_GIT" -C "$NRK_TEST_REPO" merge --no-ff -m "Merge work branch" "$NRK_ACCEPTED_COMMIT"
```

   - ハブの定期照合（5 秒間隔）により状態が `done` へ遷移したことを確認する。

---

## 4. 確認、停止、片付け

### 4.1 観測と照合

1. **M-01（掲示板・台帳・Git 照合）**：通常ルート完了後、掲示板（統括セッションの `get_board` または UI の掲示板表示）および台帳（`ledger.db` の読取り専用クエリ）から、各役割の処理・納品 ID・検査対象コミット・検収対象コミットが同じ製造納品コミットであること、独立性（`independence_ok=1` および各枠の CLI と提供元の相違）を照合する。あわせて、マージコミット `NRK_MERGE_COMMIT` を指定して、第 2 親と合格版の一致、監督のコミッター名義、基底からの到達を確認する。

```sh
"$NRK_NODE" --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1], { readOnly: true }); try { console.log({ tickets: db.prepare("SELECT id, work_no, state FROM tickets").all(), rosters: db.prepare("SELECT id, ticket_id, version, independence_ok FROM rosters").all(), slots: db.prepare("SELECT roster_id, phase, cli, model, model_vendor FROM roster_slots").all(), deliveries: db.prepare("SELECT id, ticket_id, kind, phase, delivery_commit, verdict FROM deliveries").all(), checks: db.prepare("SELECT id, ticket_id, target_commit, all_required_ok FROM check_runs").all(), posts: db.prepare("SELECT ticket_id, thread_seq, kind, author_kind, summary FROM posts").all() }); } finally { db.close(); }' "${NORANEKO_HOME_DIR}/ledger.db"
"$NRK_GIT" -C "$NRK_TEST_REPO" show -s --format="%P%n%cn <%ce>" "$NRK_MERGE_COMMIT"
"$NRK_GIT" -C "$NRK_TEST_REPO" merge-base --is-ancestor "$NRK_MERGE_COMMIT" main
```

2. **M-02（受注者書込み拒否）**：試験用本線に対し実機02〜04を実行し、OS の権限エラーを確認する。

```sh
"$NRK_NODE" src/hubgit/verify/verify-launcher.ts --launcher "$NRK_LAUNCHER" --repo "$NRK_TEST_REPO" --work-root "$NRK_WORK_ROOT" --git "$NRK_GIT" --worker-user "$NRK_WORKER" --items 02,03,04
```

3. **M-04（製造識別子による `submit_verdict` 拒否）**：自動試験 `node --test --test-name-pattern=Issue5-M-04 test/hub/e2e.test.ts` の結果と出力を証拠として記録する。

### 4.2 停止と連鎖検証（M-05, M-07）

1. 対話操作：統括の Claude Code セッションを終了する。
2. 前景実行しているハブの端末で `Ctrl-C` を押し、終了完了を待つ。
3. **待受けと起動グループの終了確認（M-07）**：ハブ停止後、MCP（`47100`）と UI（`47101`）の待受けが残っていないこと、および台帳の `launches` に記録された起動グループ（PGID）や作業プロセスが残っていないことを確認する。

```sh
lsof -nP -iTCP:47100 -sTCP:LISTEN || true
lsof -nP -iTCP:47101 -sTCP:LISTEN || true
"$NRK_NODE" --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1], { readOnly: true }); try { console.log(db.prepare("SELECT id, cli, pgid, ended_at, end_reason FROM launches ORDER BY id").all()); } finally { db.close(); }' "${NORANEKO_HOME_DIR}/ledger.db"
```

4. **M-05（承認記録連鎖の検証）**：ハブ停止後、リポジトリルートで台帳を読取り専用に開き、`verifyApprovalChain` の検証結果（`ok: true` と `count`）および同じ台帳上の設計承認（`design_approval`）と合格判定（`acceptance_pass`）の記録番号 `seq` を取得し、両方の記録番号が検証対象（`1..count`）に含まれることを照合する。

```sh
"$NRK_NODE" --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; import { verifyApprovalChain } from "./src/hub/chain.ts"; const db = new DatabaseSync(process.argv[1], { readOnly: true }); try { const result = verifyApprovalChain(db); const records = db.prepare("SELECT seq, ticket_id, kind, at FROM approval_records ORDER BY seq").all(); console.log({ result, records }); if (!result.ok || result.count === 0) process.exitCode = 1; } finally { db.close(); }' "${NORANEKO_HOME_DIR}/ledger.db"
```

5. **片付け（M-07・監督の操作）**：同じ台帳の `launches` 表と `clones` 表から、終了確認済み（`ended_at IS NOT NULL`）の起動 ID と対応するクローンパスを特定する。対象となる `${NRK_WORK_ROOT}/launches/<launch_id>/brief.json` と接続設定（`claude-mcp.json`、`copilot-mcp.json`）、空になった起動ディレクトリ、および AGY 起動に紐づくクローン内接続設定（`<clone_path>/.agents/mcp_config.json`）を削除する。終了を確認できない（`ended_at IS NULL`）起動のファイルは保留する。

```sh
"$NRK_NODE" --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1], { readOnly: true }); try { console.log(db.prepare("SELECT l.id AS launch_id, l.cli, l.ended_at, c.path AS clone_path FROM launches l LEFT JOIN clones c ON c.id = l.clone_id ORDER BY l.id").all()); } finally { db.close(); }' "${NORANEKO_HOME_DIR}/ledger.db"
sudo find "${NRK_WORK_ROOT}/launches" -maxdepth 2 -type f
sudo find "${NRK_WORK_ROOT}/clones" -maxdepth 4 -path "*/.agents/mcp_config.json"
```

6. 試行をやり直す場合は、新規チケットを使うか、別の試験領域を用意する。
