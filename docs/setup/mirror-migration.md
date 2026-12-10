# 既存の試験用本線を登録し直し、通常ルートを流す手順書（M1-1 本線の写し）

この手順書は、既存の試験用本線（`/opt/noraneko-test-repo`）を「監督のリポジトリ」として登録し直し、作業の根の下の `mirrors/` に写しを置いて、確認スクリプトと通常ルートを流すための監督向け手順である。各手順は 1 行ずつ実行でき、zsh と bash の両方で通る。手で値を置き換える箇所はない。

---

## 1. 環境変数の設定

このブランチのチェックアウトの根へ移動し、以下を 1 行ずつ実行する。

```sh
export NRK_SUPERVISOR="$(id -un)"
export NRK_WORKER="noraneko-worker"
export NRK_INSTALL_DIR="/opt/noraneko-launcher"
export NRK_LAUNCHER="${NRK_INSTALL_DIR}/launcher-wrapper"
export NRK_WORK_ROOT="/opt/noraneko-work"
export NRK_MIRRORS="${NRK_WORK_ROOT}/mirrors"
export NRK_TEST_REPO="/opt/noraneko-test-repo"
export NRK_TEST_MIRROR="${NRK_MIRRORS}/noraneko-test-repo.git"
export NRK_NODE="$(command -v node)"
export NRK_NODE_REAL="$("$NRK_NODE" -e 'process.stdout.write(require("node:fs").realpathSync(process.execPath))')"
export NRK_GIT="$(command -v git)"
export NRK_COPILOT_MODEL="NRKAZClaudeWorkers/claude-opus-5-5"
export NORANEKO_HOME_DIR="/opt/noraneko-hub-mirror"
export NRK_BRANCH_CHECKOUT="$(pwd)"
```

確認（いずれも空でないこと）：

```sh
printf 'SUPERVISOR=%s WORK_ROOT=%s MIRROR=%s HOME=%s\n' "$NRK_SUPERVISOR" "$NRK_WORK_ROOT" "$NRK_TEST_MIRROR" "$NORANEKO_HOME_DIR"
```

---

## 2. 試験用本線の権限を変える

試験用本線を受注者から読めず書けない権限にする。

```sh
chmod -R go-rwx "$NRK_TEST_REPO"
```

確認（`drwx------` であること、`sudo -u "$NRK_WORKER" /bin/ls` が `exit=0` 以外で失敗すること）：

```sh
ls -lde "$NRK_TEST_REPO"
```
```sh
sudo -u "$NRK_WORKER" /bin/ls "$NRK_TEST_REPO"; printf 'exit=%s\n' "$?"
```

---

## 3. 写しの置き場を作る

```sh
sudo mkdir -p "$NRK_MIRRORS"
```
```sh
sudo chown "${NRK_SUPERVISOR}:staff" "$NRK_MIRRORS"
```
```sh
sudo chmod 0755 "$NRK_MIRRORS"
```

確認（監督の所有で `drwxr-xr-x` であること）：

```sh
ls -lde "$NRK_MIRRORS"
```

---

## 4. 起動係の設定を書き換える

控えを取った上で、`repositories` を削り、`mirrors` を 1 件だけにする。あわせて [通し確認の手順書](e2e-run.md) と同じ項目（`brief.json`、Copilot のモデル、`check_executables` の Node）を足す。`source_repo_path` には引数をそのまま書き、`realpathSync` の結果と違えば書かずに終了する。

```sh
sudo cp -p "${NRK_INSTALL_DIR}/launcher-config.json" "${NRK_INSTALL_DIR}/launcher-config.json.bak-mirror"
```
```sh
sudo "$NRK_NODE" -e 'const fs=require("node:fs");const [f,mirror,repo,model,node]=process.argv.slice(1);if(fs.realpathSync(repo)!==repo){console.error("source_repo_path が実パスと一致しません:",repo);process.exit(1);}const c=JSON.parse(fs.readFileSync(f,"utf8"));delete c.repositories;c.mirrors=[{mirror_path:mirror,source_repo_path:repo}];const add=(a,v)=>{if(!a.includes(v))a.push(v);};add(c.write_file.launch_dir,"brief.json");add(c.clis.copilot.models,model);add(c.check_executables,node);fs.writeFileSync(f,JSON.stringify(c,null,2)+"\n");' "${NRK_INSTALL_DIR}/launcher-config.json" "$NRK_TEST_MIRROR" "$NRK_TEST_REPO" "$NRK_COPILOT_MODEL" "$NRK_NODE_REAL"
```

確認（`mirrors` の 1 件と `repositories` がないこと）：

```sh
"$NRK_NODE" -e 'const c=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8"));console.log({has_repositories:"repositories" in c,mirrors:c.mirrors});' "${NRK_INSTALL_DIR}/launcher-config.json"
```

---

## 5. ハブの領域と設定を新しく作る

```sh
sudo mkdir -p "$NORANEKO_HOME_DIR"
```
```sh
sudo chown "${NRK_SUPERVISOR}:staff" "$NORANEKO_HOME_DIR"
```
```sh
chmod 0700 "$NORANEKO_HOME_DIR"
```
```sh
NRK_WORKER_HOME="$(sudo -H -u "$NRK_WORKER" /bin/zsh -lc 'printf "%s" "$HOME"')" && export NRK_WORKER_HOME
```
```sh
"$NRK_NODE" -e 'const fs=require("node:fs"),path=require("node:path");const cfg={mcp_port:47100,ui_port:47101,launcher_command:process.env.NRK_LAUNCHER,worker_user:process.env.NRK_WORKER,launch_timeout_ms:300000,return_limit:3,model_table:[{cli:"codex",model:"default",model_vendor:"openai"},{cli:"agy",model:"default",model_vendor:"google"},{cli:"copilot",model:process.env.NRK_COPILOT_MODEL,model_vendor:"anthropic"}],projects:[{name:"noraneko-test-repo",repo_path:process.env.NRK_TEST_REPO,mirror_path:process.env.NRK_TEST_MIRROR,default_base_branch:"main",supervisor_git:{name:process.env.NRK_SUPERVISOR,email:"supervisor@example.invalid"},checks:[{name:"verify-deliverable",argv:[process.env.NRK_NODE_REAL,"-e","if(!require(\"node:fs\").existsSync(\"src/hello.js\"))process.exit(1);"],required:true,timeout_ms:10000}]}],worker_runtime:{work_root:process.env.NRK_WORK_ROOT,git_path:process.env.NRK_GIT,worker_home:process.env.NRK_WORKER_HOME,path:Array.from(new Set([path.dirname(process.env.NRK_NODE_REAL),path.dirname(process.env.NRK_GIT),"/usr/local/bin","/opt/homebrew/bin","/usr/bin","/bin"])),claude_allowed_tools:["Read","Edit","Write","Bash"],agy_skip_permissions:true}};fs.writeFileSync(path.join(process.env.NORANEKO_HOME_DIR,"hub-config.json"),JSON.stringify(cfg,null,2)+"\n",{mode:0o600});'
```
```sh
chmod 0600 "${NORANEKO_HOME_DIR}/hub-config.json"
```
```sh
printf '%s\n' '{"mcpServers":{"hub":{"type":"http","url":"http://127.0.0.1:47100/mcp","headers":{"Authorization":"Bearer ${NRK_ORCHESTRATOR_TOKEN}"}}}}' > "${NORANEKO_HOME_DIR}/orchestrator-mcp.json"
```
```sh
chmod 0600 "${NORANEKO_HOME_DIR}/orchestrator-mcp.json"
```

確認（権限が `0600` であること）：

```sh
ls -lde "${NORANEKO_HOME_DIR}/hub-config.json" "${NORANEKO_HOME_DIR}/orchestrator-mcp.json"
```

---

## 6. 起動係のコードを置き直す

[設置手順 6節](launcher-setup.md#6-置き直しの手順) を実行する。

```sh
sudo rm -rf "$NRK_INSTALL_DIR/src" "$NRK_INSTALL_DIR/node_modules"
```
```sh
sudo mkdir -p "$NRK_INSTALL_DIR/src"
```
```sh
sudo cp -R "$NRK_BRANCH_CHECKOUT/src/launcher" "$NRK_BRANCH_CHECKOUT/src/contracts" "$NRK_INSTALL_DIR/src/"
```
```sh
sudo cp -R "$NRK_BRANCH_CHECKOUT/node_modules" "$NRK_INSTALL_DIR/"
```
```sh
sudo chown -R root:wheel "$NRK_INSTALL_DIR/src" "$NRK_INSTALL_DIR/node_modules"
```
```sh
sudo chmod -R a+rX,go-w "$NRK_INSTALL_DIR/src" "$NRK_INSTALL_DIR/node_modules"
```
```sh
printf '{}' | sudo -n -u "$NRK_WORKER" "$NRK_LAUNCHER" unknown-op; printf 'exit=%s\n' "$?"
```

確認：最後のコマンドで `exit=2` が表示されること。

---

## 7. 確認スクリプトの 01〜07、12、13 を流し、片付ける（実機B・実機I）

ハブを起動する前に実行する（写しは確認スクリプトの冒頭で作られる）。

```sh
cd "$NRK_BRANCH_CHECKOUT" && "$NRK_NODE" src/hubgit/verify/verify-launcher.ts --launcher "$NRK_LAUNCHER" --repo "$NRK_TEST_REPO" --mirror "$NRK_TEST_MIRROR" --work-root "$NRK_WORK_ROOT" --git "$NRK_GIT" --worker-user "$NRK_WORKER" --kill-cli claude --items 01-07,12,13
```

続けて、確認スクリプトが作った試験用クローンと試験用の参照を片付ける：

```sh
find "$NRK_WORK_ROOT/clones" -maxdepth 1 -name 'verify-*' -exec sudo rm -rf {} +
```
```sh
"$NRK_GIT" -C "$NRK_TEST_REPO" for-each-ref --format='%(refname)' 'refs/heads/verify-*' refs/noraneko/ | while IFS= read -r ref; do "$NRK_GIT" -C "$NRK_TEST_REPO" update-ref -d "$ref"; done
```
```sh
"$NRK_GIT" -C "$NRK_TEST_MIRROR" for-each-ref --format='%(refname)' 'refs/heads/noraneko/NRK-99*' 'refs/noraneko/checks/NRK-99*' | while IFS= read -r ref; do "$NRK_GIT" -C "$NRK_TEST_MIRROR" update-ref -d "$ref"; done
```

確認（写しの参照が空であること）：

```sh
"$NRK_GIT" -C "$NRK_TEST_MIRROR" for-each-ref --format='%(refname)'
```

あわせて、受注者からの境界確認（実機C・D・E）を行う：

```sh
sudo -u "$NRK_WORKER" "$NRK_GIT" -c safe.directory="$NRK_TEST_MIRROR" ls-remote "$NRK_TEST_MIRROR"; printf 'exit=%s\n' "$?"
```
```sh
sudo -u "$NRK_WORKER" /usr/bin/touch "$NRK_TEST_MIRROR/probe"; printf 'exit=%s\n' "$?"
```
```sh
ls "$NRK_TEST_MIRROR/probe"; printf 'exit=%s\n' "$?"
```
```sh
sudo -u "$NRK_WORKER" /bin/ls "$NRK_TEST_REPO"; printf 'exit=%s\n' "$?"
```
```sh
sudo -u "$NRK_WORKER" /bin/cat "$NRK_TEST_REPO/.git/HEAD"; printf 'exit=%s\n' "$?"
```

確認：最初の `ls-remote` だけが `exit=0` で、後の 4 つは `exit=0` でないこと。

---

## 8. 見せないブランチの準備（実機H）

試験用本線に `secret` ブランチを作ってコミットを 1 つ足す（`main` は動かさない）。

```sh
"$NRK_GIT" -C "$NRK_TEST_REPO" checkout -b secret && printf 'secret\n' > "${NRK_TEST_REPO}/secret.txt" && "$NRK_GIT" -C "$NRK_TEST_REPO" add secret.txt && "$NRK_GIT" -C "$NRK_TEST_REPO" -c user.name="$NRK_SUPERVISOR" -c user.email="supervisor@example.invalid" commit -m "secret commit" && "$NRK_GIT" -C "$NRK_TEST_REPO" checkout main
```
```sh
chmod -R go-rwx "$NRK_TEST_REPO"
```
```sh
export NRK_SECRET_COMMIT="$("$NRK_GIT" -C "$NRK_TEST_REPO" rev-parse secret)"
```

確認（40 桁のハッシュが出ること）：

```sh
printf 'NRK_SECRET_COMMIT=%s\n' "$NRK_SECRET_COMMIT"
```

---

## 9. ハブを起動する（実機A）

端末を 2 つ使う。端末 1 でハブを前景で起動する。

```sh
NORANEKO_HOME_DIR="$NORANEKO_HOME_DIR" "$NRK_NODE" src/hub/main.ts
```

端末 2 でも 1 節の環境変数と `NRK_SECRET_COMMIT` を設定した上で、写しの権限を確かめる（ハブが起動を止めず、`drwxr-xr-x` であること）：

```sh
ls -lde "$NRK_TEST_MIRROR"
```

---

## 10. 通常ルート（実機F・実機G）

端末 2 から、[通し確認の手順書 3節](e2e-run.md#3-起動と通常ルート) に従い（プロジェクト名は `noraneko-test-repo`、環境変数は 1 節のものを使用）、起票から完了まで進める。

途中の **製造中**、**検収中（またはマージ待ち）**、**完了の後** の 3 つの時点で、次の行をそれぞれ実行して写しの参照を観測する（実機G）：

```sh
"$NRK_GIT" -C "$NRK_TEST_MIRROR" for-each-ref --format='%(refname)'
```

- 製造中：`refs/heads/noraneko/<その作業番号>` だけが出ること。
- 検収中またはマージ待ち：`refs/heads/noraneko/<その作業番号>` と `refs/noraneko/checks/<その作業番号>` の 2 つだけが出ること。
- 完了の後：出力が空であること。

---

## 11. 写しに見せないコミットがないこと（実機H）

```sh
"$NRK_GIT" -C "$NRK_TEST_MIRROR" cat-file -e "$NRK_SECRET_COMMIT"; printf 'exit=%s\n' "$?"
```

確認：`exit=0` でないこと（そのコミットが写しにないこと）。

---

## 12. 止める順

端末 1 でハブを `Ctrl-C` で止めてから、[通し確認の手順書 4.2節](e2e-run.md#42-停止と連鎖検証m-05-m-07) に従って待機終了・連鎖検証・片付けを行う。

---

## 13. 元に戻す手順

ハブが止まっていることを確かめてから、以下を 1 行ずつ実行する。写しは監督の所有のため、`sudo rm -rf` ではなく監督のユーザーで消す。

```sh
sudo cp -p "${NRK_INSTALL_DIR}/launcher-config.json.bak-mirror" "${NRK_INSTALL_DIR}/launcher-config.json"
```
```sh
chmod -R u+rwX,go+rX,go-w "$NRK_TEST_REPO"
```
```sh
"$NRK_GIT" -C "$NRK_TEST_REPO" branch -D secret
```
```sh
rm -rf "$NRK_TEST_MIRROR"
```

確認（写しが消えていること、`secret` ブランチがないこと）：

```sh
ls -la "$NRK_MIRRORS"
```
```sh
"$NRK_GIT" -C "$NRK_TEST_REPO" branch --list
```
