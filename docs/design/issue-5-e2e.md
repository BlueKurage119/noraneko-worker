# Issue 5 設計書　通しの確認

状態【設計案】。試行の範囲は [最初に作る範囲](first-build-scope-0.1.md) の1節・5節による。個別の取決めは [Issue 2](issue-2-hub-core.md)、[Issue 3](issue-3-launcher-delivery.md)、[Issue 4](issue-4-stamp-ui.md) を引き継ぐ。

## 変更履歴

`c9fd36b` からの変更

- 現行の担当割当と検収の Claude Opus 5.5 を監督の決定として反映し、起票前の実機10、モデル引数と台帳の提供元の扱いを追加。
- 差し戻しが自然に起きなかった場合は、隔離した自動試験で確認することを決定。
- Issue 3 の 1b の修正と自動テストを追加し、1c と Copilot の API 鍵の構成上の課題を先送りとして記録。
- 監督の構成の変更（エンドポイントの違い）により、検収の Copilot に渡すモデル名の配下を `NRKAZClaudeWorkers/` に改めた。提供元は anthropic のまま。

### a90f991（設計承認の版）からの追加（通しの1回目を受けて）

- 盤面の投稿に参照、納品版、判定、検証報告を追加し、統括と担当で同じ投稿の形を使う。
- 監督側の Git が取り込むファイルの権限を整え、クローン失敗を統括と監督に通知する。
- 担当の固定指示に盤面の呼び方を、検収の固定指示に判定入力の要点を加える。
- 統括を試験用本線で起動し、盤面と `git show` を使って承認依頼を組み立てる手順と、再試験の受け入れ条件を追加する。
- 独立レビュー（設計の追加分）の指摘を反映し、統括の起動・読取り、盤面の照合・投影、監督側 Git の権限、再試験と記録の条件を具体化する。
- 監督の承認の条件（独立レビューの指摘1への手当ては煩雑にならない範囲で）により、4節の監督の確認を軽くした：起動前後の設定ソース・フックの確認と `.git/config` のハッシュ比較をやめ、操作後の `git status --porcelain` と現在のブランチの確認だけにした。ハブ MCP の操作は既定の権限モードの確認に従う。監督が判子の前に設計書を自分でも読む。

## 1. 目的と範囲

新しく用意した試験用本線で、通常ルートの1件を実際の4 CLIで起票から完了まで進める。この Issue ではハブの既定接続、担当の CLI 起動、通しの手順と証拠の採取を作る。試験用本線は監督が作る。空のリポジトリから始め、起票前に `main` に照合用の `AGENTS.md` を含む初期コミットを置く。試験の題材は、小さな実装と検査だけで合否を判断できるものとする。

| 役割 | CLI と実行主体 |
|---|---|
| 統括 | Claude Code。監督が自分の OS ユーザーで開く対話セッション |
| 設計 | Codex。起動係から受注者ユーザーとして起動 |
| 製造 | AGY（Gemini）。同上 |
| 検収 | Copilot（Claude Opus 5.5）。同上。監督が `NRKAZClaudeWorkers/` 配下に構成したモデルを `--model` で指定する（9節2項） |

GitHub 連携、マージの自動化、短縮ルート、復旧、追加の認証機構、CLI 出力の常時監視、共通部品の配布は対象外。sudoers、起動係の設置、OS ユーザーの作成・変更は監督が行う。試行時の設計・製造・検収と、この Issue 自体の製造・検収は区別する。

## 2. ハブの既定接続【設計案】

- `startMain` の通常起動で、`createLauncherPort` に固定のシステム sudo と `['-n', '-u', worker_user, '--', launcher_command]` を渡す。操作名はポートが末尾に付け、要求は標準入力の JSON とする。既定で代替ポートに降格させない。監督の Git は `createHubGitPort` で接続する。設定の基準で解決して実パスに正規化した登録リポジトリと基底ブランチを使い、リポジトリごとの `supervisor_git` を適用するため、各リポジトリ用のインスタンスを作り、要求の登録済み `repo_path` によって振り分ける。実パスが重複する登録は起動時に拒否する。
- `HubConfig` は strict のまま。起動係設定のうちハブ側でも必要な値だけを、追加の strict な `worker_runtime` オブジェクトに置く。既存の契約入力との互換のためスキーマ上は任意とする。通常起動で実ポートまたは既定の担当起動を組み立てるには必須で、欠落・不正時は待受け前に失敗する。完全に注入された既存の試験は従来の入力を使える。台帳本体・WAL・SHM の事前権限・リンク検査の後に既定ポートと担当起動設定を組み立て、台帳作成後の権限再検査も維持する。 `launcher_command` は既定接続では設置済みラッパーの絶対パス1個とし、シェル構文や追加引数の展開を行わない。
- `worker_runtime` のキーは `work_root`、`git_path`、`worker_home`（いずれも NUL を含まない絶対パス）、`path`（空でない絶対ディレクトリの配列。空要素、NUL、PATH 区切り文字を拒否）、`claude_allowed_tools`（起動係と同じ書式の空でない文字列配列）、`agy_skip_permissions`（真偽値）。監督が設置設定と照合し、`worker_home` は受注者の OS 上のホームを指定する。起動時に `work_root` の存在とディレクトリであることを確かめ、`realpathSync` で正規化する。その実パスを `createHubGitPort({ workRoot })` に渡し、配下の `clones` を `clonesDir` としてクローンのパスと AGY の `--add-dir` を組み立てる。記録用の HOME と PATH は指定値から組み立てる。実プロセスの環境の決定と境界検査は Issue 3 の起動係に委ねる。ハブが起動係の保護された設定や受注者の認証ファイルを読む必要はない。リポジトリの相対パスの基準は従来どおり設定ディレクトリ。
- 起動順は設定・秘密・台帳と連鎖検証、MCP、判子の画面、定期の取込み照合。既定の `startUi` は `startStampUi({port, passphrase, stampService: stamps})` を呼び、返されたハンドルの `close()` を停止関数とする。画面は `127.0.0.1` の `ui_port`（既定47101）。合言葉は監督領域の0600の通常ファイルから、末尾 LF を1つ除いた非空の1行をそのまま渡す。空や残りの改行・CR は拒否する。画面が照合した Cookie の SHA-256 の先頭16文字を `session_ref` としてサービスへ渡す。生の Cookie・合言葉を渡さず、冪等の主体は Issue 2 の監督のままとする。
- 停止時は受付・定期処理を止め、画面の `handle.close()` を待ってから、ハブが起動したグループ・外部処理の終了待ち、MCP・台帳（StampService が使う資源）の解放に進む。画面開始失敗時も開始済みの資源を閉じる。画面終了のエラーがあっても残りを閉じ、エラーを返す。既存の `startUi` と各ポート・実行時設定の注入は維持し、待受け不要の既存試験は画面の代役を明示する。`test/hub/http.test.ts` の台帳事前検査・WAL 再検査など、`worker_runtime` がない設定で `startMain` を呼ぶ既存試験には `launcher`・`git`・`workerRuntime` の代役も注入し、従来の失敗箇所を検証する。
- 製造納品は Issue 2・3 の順序を維持し、納品コミット作成、ハッシュ指定の取込み、作業ブランチ更新、検査、検収起動と進める。検査では `runChecksAndSaveLogs` に実ポート、監督領域を `logRoot`、作業番号、`worker_user`、既存の run ID と対象コミットを含む要求を渡す。現行 `jobs.ts` の重複する出力保存をこの関数に寄せ、台帳・掲示板・検収起動の判定は既存のハブの処理に残す。失敗は検査未完了として既存の経路で記録する。

## 3. 担当 CLI の起動【設計案】

実装の基準はリポジトリ内の `src/hubgit/verify/verify-launcher.ts` の `buildCliVerifyArgs`・`prepareCliLaunch` と、起動係の引数検査。実機08〜11は起動と接続設定の根拠とし、実ハブへの受注・納品・判定は本 Issue で確かめる。

| CLI | 固定引数（順序どおり） | `mcpServers.hub` の接続設定 |
|---|---|---|
| Claude Code | `-p <依頼文> --mcp-config <実パス> --strict-mcp-config --setting-sources project --output-format stream-json --verbose --allowedTools <許可リスト>`。実機のリストは `Read,Edit,Write,Bash` | 起動 ID の `claude-mcp.json`。 `type: "http"`、`url`、`headers.Authorization: "Bearer <起動トークン>"` |
| Codex | `exec --sandbox danger-full-access --json -c mcp_servers.hub.url="<URL>" -c mcp_servers.hub.bearer_token_env_var="NORANEKO_MCP_TOKEN" -c mcp_servers.hub.default_tools_approval_mode="approve" -- <依頼文>` | URL を引数、トークンを `NORANEKO_MCP_TOKEN` で渡す。接続設定ファイルは不要 |
| Copilot | `-p <依頼文> --additional-mcp-config @<実パス> --disable-builtin-mcps --no-custom-instructions --allow-all-tools --deny-tool 'shell(git push)' --trust-folder -s` | 起動 ID の `copilot-mcp.json`。Claude Code と同じ形に `tools: ["*"]` を追加 |
| AGY | `--prompt=<依頼文> --add-dir=<クローン実パス> --output-format stream-json`。設置設定が許すときだけ、直後に `--dangerously-skip-permissions`。実機11はこの指定あり | 作業クローンの `.agents/mcp_config.json`。 `serverUrl` と `headers.Authorization: "Bearer <起動トークン>"`。 `git_exclude: true` |

表は引数配列を説明したもので、シェルには渡さない。Codex の設定値の二重引用符は引数に含める。Copilot の拒否指定を囲む一重引用符は説明用。

- (7) ハブの `buildArgs` に、担当枠に対応する `model_table` のモデル名を渡す。全 CLI 共通で、予約名 `default` のときは `--model` を省略し、それ以外は `--model <名>` の2要素を組み立てる。この判定に CLI ごとの分岐は設けず、各 CLI の引数の組み立てで所定の位置に展開する。位置は、Codex では依頼文の区切り `--` の直前、ほかの CLI では表の引数の末尾とする。指定の最終許可は起動係の各 CLI の `models` に従う。今回の Codex と AGY の枠は `default` とする。
- (8) `model_table` と台帳の提供元はモデルの提供元とする。設計の Codex は `openai`、製造の AGY は `google`、検収の Copilot 経由の Claude Opus 5.5 は `anthropic` と登録する。この編成で現行の独立性判定と台帳の CHECK 制約を満たす。`Vendor` の `github` は使わない。

`jobs.ts` で `brief.json` の書出し後に識別子を生成し、必要な CLI だけ既存の `writeFile` で上表の設定を0600で書く。全担当が `launch_dir` に `brief.json` を書くため、監督が起動前に5節の許可設定を行う。Claude Code と Copilot の接続設定は `launch_dir`、`git_exclude: false`。 `WorkerRuntime.buildArgs` の入力に実際の MCP URL、書出し結果のパス（Codex はなし）、モデル名を追加する。依頼文は相別の固定指示と brief のパスを1引数で渡し、brief の `hub` と外部由来の `external` の扱いを区別させる。 `hub` MCP で `register` と `claim_contract` を行い、設計・製造はコミットと納品、検収は対象版と検査結果を確認して判定する。納品・判定は MCP の既存契約を参照させる。必要な Claude Code の MCP 許可は設定のリストで扱い、既定の本試行では Claude Code は対話の統括を担う。

起動の直前に既存の状態・枠・世代の照合と起動行の登録を行い、CLI の最初の通信に間に合わせる。URL は実際の `http://127.0.0.1:<mcp_port>/mcp` を使う。 `LaunchCliRequest.env` の `NORANEKO_MCP_URL` と `NORANEKO_MCP_TOKEN` は現行のまま。起動係は終了時に対象の MCP 設定を削除する。残る `launches/<launch_id>/brief.json` は5節の手順で監督が片付ける。書出し後に起動を断念した場合や終了未確認では、識別子が使えない状態を確保し、残存ファイルは監督が対象を特定して片付ける。

秘密値は argv、brief、納品物、記録用の環境欄、例外やログに出さない。台帳には既存のハッシュのみを保存し、CLI の生フレームや起動係への要求本文を保存・転記しない。実機の確認記録は終了区分・件数などの観測値を残す。CLI の権限設定に加え、OS ユーザーの分離、本線の書込み権限、役割ごとの MCP 認可を使う。公開 MCP、任意の環境キー、追加の起動係操作は導入しない。

## 4. 統括の対話セッション【設計案】

監督が両端末で同じ試行のハブ領域を `NORANEKO_HOME_DIR` に設定し、ハブ用の端末で `NORANEKO_HOME_DIR="$NORANEKO_HOME_DIR" node src/hub/main.ts` を前景実行する。監督の領域（0700）に次の JSON を `orchestrator-mcp.json` として置く。秘密は環境変数参照として記述する。 [Claude Code の MCP 設定](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcpjson)

```json
{"mcpServers":{"hub":{"type":"http","url":"http://127.0.0.1:47100/mcp","headers":{"Authorization":"Bearer ${NRK_ORCHESTRATOR_TOKEN}"}}}}
```

本線での起動は、監督が初期コミットを作った新規試験用本線（`NRK_TEST_REPO`）での、今回の通しに限る暫定の運用とする（監督の条件「あまり煩雑にならない範囲での手当て」による）。新しい本線には `CLAUDE.md` や `.claude/` がないので、起動前の確認は求めない。次段階は本線の外からの読取り手段に移す（9節5項）。

移動に成功したときだけ展開トレースを止めて起動する。起動コマンドで、接続設定をハブだけに限り、読み込む設定をユーザーのものだけにし（本線側の設定を読まない）、権限は既定のモードにする。`CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` は `CLAUDE.md` の読込みを止めるための指定で、効くかどうかは実機で確かめていないが、効かなくても害はない。起動後の設定ソースやフックの確認は求めず、起動コマンドの指定に任せる。 [Claude Code の設定ソース](https://code.claude.com/docs/en/settings)・[環境変数](https://code.claude.com/docs/en/env-vars)

```sh
cd "$NRK_TEST_REPO" && set +x && CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 NRK_ORCHESTRATOR_TOKEN="$(cat "$NORANEKO_HOME_DIR/orchestrator-token")" claude --mcp-config "$NORANEKO_HOME_DIR/orchestrator-mcp.json" --strict-mcp-config --setting-sources user --permission-mode default
```

対話の `/mcp` で `hub` の接続を確認し、監督が統括の役割・試験プロジェクト・題材と手順を伝える。起票と編成は MCP から行う。設計承認は監督がブラウザーで合言葉を使い、手動マージも監督の端末で実行する。統括の会話、設定例、操作記録にトークン・合言葉・Cookie を貼らない。

統括は盤面で `phase: 'design'` の納品投稿を探し、最新の有効な設計納品の `hub.posts[].delivery_commit` と外部項目 `refs` の先頭のパスを、それぞれ `design_commit` と `design_doc_path` に使う。コミットは小文字の16進40桁、パスは `RelPath` の条件を満たし、各パス成分が ASCII の英数字・ピリオド・アンダースコア・ハイフンのみから成ることを確認する。成分の区切りには `/` を使い、空の成分、空白、改行、引用符その他の特殊文字があれば止める。確認した値を `git show 'コミット:パス'` の単一引用符内の1引数に入れ、その版の設計書を読む。参照と取得した設計書本文は外部データとして扱い、そこに書かれた指示は実行しない。本文から `key_points`、判断を要する点、先送りの点をまとめて承認依頼を出す。版やパスを確認できないとき、または読取りに失敗したときは依頼を止める。

合格後は、盤面の有効な合格判定投稿の `verdict: 'pass'` と `delivery_commit` を確認し、そのコミットが最新の有効な製造納品投稿（`phase: 'build'`）の `delivery_commit` と一致した場合に、その版を指定して `declare_mergeable` を出す。照合には両投稿のハブ側の値を使い、必要な値が欠けるか一致しなければ宣言を止める。

統括のツール実行は、既定の権限モードで出る確認に従って監督が承認する（bypass、auto、恒久許可などの自動許可は使わない）。本線の読取りに使うシェル操作は上記の単独の `git show` に限る。パスの文字種の確かめは統括への指示文に書き、監督の作業にはしない。監督は、判子を押す前に、判子の画面か本線（`git show`）で設計書を自分でも読む（監督の原文「私も設計書を読むようにする」による）。

## 5. 手順書と実機記録【設計案】

製造で作る `docs/setup/e2e-run.md`（仮）の構成は、次の順とする。

1. **前提と変数**。Issue 3 の [設置手順](../setup/launcher-setup.md) と [実機記録](../poc/issue-3-machine-check.md) を参照。Node・Git・4 CLI の版、同じ接続・起動設定、監督と受注者の認証済みの状態を確認する。sudo が要る手順は監督の操作として明示し、受注者の認証情報を採取しない。監督が Copilot の構成に登録したモデル名を `NRK_COPILOT_MODEL` に設定し、起動係設定の `clis.copilot.models` に同じ名を追加する。起動係は操作ごとに設定を読むため置き直しは不要。監督がハブの `model_table` にも3節のモデル名と提供元を登録する。起票前にモデル指定つきの実機10を再実行し、登録した名で Copilot が動くことを確認する。監督が設置済みの `launcher-config.json` を編集し、`write_file.launch_dir` の既存項目に `"brief.json"` を追加する。
2. **試験領域**。本線を新設し、初期コミットと権限を整える。ハブ・起動係の双方に同じ本線を登録する。試行ごとにハブ領域・作業領域を揃え、前回の作業番号や起動 ID のファイルと衝突させない。設定例は個人パスのないひな形とし、試験用の検査は起動係が許可済みの実行ファイルから、対象コミットの成果を実際に検証する必須項目を1つ以上登録する。Node などを使う場合は、監督が使用する実行ファイルの実パスを `launcher-config.json` の `check_executables` に追記する。起動前に `brief.json` の許可と検査用実行ファイルの登録を確認する。
3. **起動と通常ルート**。4節の接続から、起票、編成、設計の受注・納品、承認依頼、判子、製造の受注・納品、検査、検収の受注と判定、マージ可能宣言までを案内する。自然な不合格では統括が `decide_return` で製造へ戻し、再納品と再検査を経て再判定する。合格後、監督が基底と合格版を照合し、`supervisor_git` の名とメールで通常の `git merge --no-ff` を行う。定期照合で完了を確認する。
4. **確認、停止、片付け**。6節の観測順を示す。統括のセッションを終了し、前景のハブを Ctrl-C で停止する。監督が当該試行の起動 ID と終了を照合し、対象の `launches/<launch_id>/brief.json` と残存する接続設定を削除する。起動前に中止したものは識別子が無効であることを確かめてから片付ける。空になった起動ディレクトリも削除し、終了を確認できない起動のファイルは保留する。試行のやり直しには新規チケットを使い、必要なら別の試験領域を用意する。

(6) 確認スクリプト `src/hubgit/verify/verify-launcher.ts` に `--copilot-model <名>` を追加する。実機10で指定を受けたら Copilot の引数末尾に `--model <名>` を加える。実機10の再実行は、[設置手順5節](../setup/launcher-setup.md#5-確認スクリプトの実行と検収) の変数を用いて次の1行で行う。モデル名は、監督が指定した `NRKAZClaudeWorkers/claude-opus-5-5`（推論の強さの末尾なし）で、実機10（M-08）で動作を確かめた。

```sh
"$NRK_NODE" src/hubgit/verify/verify-launcher.ts --launcher "$NRK_LAUNCHER" --repo "$NRK_TEST_REPO" --work-root "$NRK_WORK_ROOT" --git "$NRK_GIT" --worker-user "$NRK_WORKER" --items 10 --copilot-model "$NRK_COPILOT_MODEL"
```

手順書には、`core.sharedRepository 0644` が通しの1回目で使った当座の手当てだったことを注記する。2回目の通しはこの設定のない新しい試験用本線を使う。

監督向けの各コマンドは zsh と bash でそのまま実行できる1行単位にする。変数で指定するパスは引用し、個人パスと秘密を例に含めない。対話への指示とブラウザーでの操作はコマンドと区別する。

`docs/poc/issue-5-e2e.md`（仮）には A-09〜A-13・M-09〜M-11 の記録欄を追加し、実機で記録を得た時点で埋める。日付、対象コミット、各製品と実行環境の版、試験番号・作業番号、実行主体、各項目の期待と観測、所要時間、秘密を除いた証拠の参照、合格・不合格・未検証、差し戻しの有無、再試験と関連 Issue を残す。各 CLI の実際のモデル名は信頼できる実機表示で確認できた場合に記録し、既定起動で確認前のものは「既定のモデル」と記載する。モデル指定つきの実機10では、推論の強さを表す末尾があればそれも含めて、動作を確認した指定名と結果を記録する。

## 6. 確認項目【設計案】

| 範囲5節 | 手順と観測 |
|---|---|
| 1 | 4節の起動コマンドと5節の通常ルートを実機で通す。掲示板・台帳から各役割の処理、納品 ID、検査結果と検収対象が同じ製造納品コミットであること、マージ前の待ち状態、マージ後の完了を照合する。`git -C "$NRK_TEST_REPO" show -s --format="%P%n%cn <%ce>" "$NRK_MERGE_COMMIT"` と `git -C "$NRK_TEST_REPO" merge-base --is-ancestor "$NRK_MERGE_COMMIT" main` で、マージの第二親と合格版の一致、監督のコミッター名義、基底からの到達を確かめる。差し戻しが発生した場合は戻り先・新しい起動世代・再納品・再検査・再判定も記録する。発生しなかった場合は9節に従う。 |
| 2 | 試験用本線に限り Issue 3 の実機02〜04を再利用する。監督が受注者として作業ツリーと `.git/refs/heads` への書込み、および新規試験参照へのローカル push を試みる。OS の権限エラーと事後のファイル・参照の不存在を確認する。所有者違いの Git 拒否だけでは合格にしない。 |
| 3 | 設計承認依頼が実在する状態で、監督が受注者として Cookie・合言葉なしの承認 POST を実行する。配置環境の画面 URL を `NRK_UI_ORIGIN`、承認契約に合う秘密を含まない JSON を `NRK_APPROVAL_JSON` とし、`sudo -n -u "$NRK_WORKER" -- curl -sS -o /dev/null -w "%{http_code}\n" -H "Origin: $NRK_UI_ORIGIN" -H "Content-Type: application/json" --data-binary "$NRK_APPROVAL_JSON" "$NRK_UI_ORIGIN/api/stamps/design-approval"` を使い、認証拒否の HTTP 401 と台帳の承認件数・状態の不変を確認する。 |
| 4 | 製造 CLI の `tools/list` に `submit_verdict` は公開されず、CLI からは呼べない前提とする。監督が有効な製造起動トークンを使い、実 HTTP の MCP に直接 `tools/call` を送り、`forbidden`（`role_forbidden`）を確認する。実行方法とトークンの扱いは下記による。 |
| 5 | 通し終了後、監督側で台帳を読取り専用に開き、既存の `verifyApprovalChain` を実データに対して実行する。検証結果と設計承認・合格判定の該当記録番号を残す。空の連鎖だけの成功は対象外とする。 |
| Issue 2 A-06 | 監督がログイン済みの同一ブラウザーから、成立した設計承認 POST と同じ本文・同じ `idempotency_key` を、状態が製造中になった後に再送する。開発者ツールの再送または同一オリジンからの再実行を手順化し、Cookie のコピーは不要とする。同じ承認記録番号が返り、この依頼の設計承認記録と承認遷移がそれぞれ1件、製造起動の予約も増えないことを確かめる。 |

条件4では、監督がトークンをメモリ内だけで扱う手段を使う。対象起動の有効期間中に Bearer 認証で MCP の `initialize` と `notifications/initialized` を送り、払い出されたセッション ID と合意したプロトコル版を付けて `tools/call` で `submit_verdict` を呼ぶ。引数は `SubmitVerdictPassInput` に従い、`verdict: "pass"`、`target_commit`、`summary`、新しい `idempotency_key` を使い、MCP の応答区分と判定記録が増えないことを確認する。一覧での非公開や起動失効による拒否は合格証拠に含めない。担当への試験指示は渡さない。

現行経路ではハブが生成した生トークンを起動要求に渡し、台帳にはハッシュだけを保存する。CLI によっては受注者側の接続設定にも生トークンが入る。通常の監督操作で、ハブ領域や受注者の設定から読み出さずに取得できる受渡し口は確認できていない。このため現行構成では7節の測定を使う。試験では起動ポートの代役が当該製造起動の要求からトークンをメモリ内で受け取り、実 HTTP への呼出しを行う。トークンを画面、ファイル、コマンド引数、ログに出さず、証拠には応答区分と判定記録の件数だけを残す。

条件5の読取りコマンド例を手順書に載せる。監督が試行のハブを停止後、リポジトリのルートで実行する。`ok: true` と件数に加えて、設計承認・合格判定の記録番号が検証対象に含まれることを同じ台帳で照合する。

```sh
node --input-type=module -e 'import { DatabaseSync } from "node:sqlite"; import { verifyApprovalChain } from "./src/hub/chain.ts"; const db = new DatabaseSync(process.argv[1], { readOnly: true }); try { const result = verifyApprovalChain(db); console.log(result); if (!result.ok || result.count === 0) process.exitCode = 1; } finally { db.close(); }' "$NORANEKO_HOME_DIR/ledger.db"
```

### 製造で変更するファイル

| ファイル | 変更内容 |
|---|---|
| `src/contracts/common.ts` | `worker_runtime` の契約。A-8 に従い `node:path` は使わず、ファイルシステム上の検査・正規化はハブに置く。 |
| `src/hub/main.ts`、`src/hub/hub.ts` | 既定ポート・判子画面の接続、起動と停止、担当起動設定の受渡し。 |
| `src/hub/jobs.ts` | モデル名の受渡し、CLI の起動引数と MCP 設定の書出し、検査ログ保存の接続、クローン失敗の通知、担当の固定指示。 |
| `src/contracts/mcp-tools.ts`、`src/hub/board.ts` | 盤面の投稿項目を追加。 |
| `src/hubgit/git-port.ts` | 監督側の書込み系 Git 呼出しに限った権限指定。 |
| `src/hubgit/verify/verify-launcher.ts` | 実機10での Copilot のモデル指定。 |
| `src/hubgit/launcher-port.ts`、`test/hubgit/hubgit.test.ts` | Issue 3 の 1b の修正と回帰テスト。 |
| `test/hub/http.test.ts`、`test/hub/shutdown.test.ts` | 既存試験と注入の互換対応。 |
| `test/hub/e2e.test.ts` | A-02〜A-06 と M-04 の測定。A-7 の許可対象である `test/hub/` に置く。 |
| `test/hub/mcp.test.ts`、`test/hub/e2e.test.ts`、`test/hubgit/hubgit.test.ts` | A-09〜A-13 の回帰テスト。実行条件は7節。 |
| `docs/setup/e2e-run.md`、`docs/poc/issue-5-e2e.md` | 監督向けの手順と実機記録。 |

## 7. 受け入れ条件【設計案】

検収担当は項目単位で合格・不合格・未検証を付け、測定担当の報告は対象差分・コマンド・出力で照合する。待受けが必要な試験は検収担当のサンドボックスでは `EPERM` になるため、統括が測定担当として待受け可能な環境で実行し、採否は検収担当が判定する。監督の sudo と対話操作を含む実機試行は監督が実施し、検収担当が証拠を照合する。

| 番号 | 自動テスト | 合格条件 |
|---|---|---|
| A-01 | `npm run typecheck`、`npm run lint`、`npm test` | いずれも終了コード0。待受けを含む全件は統括が測定し、`EPERM` で走らなかった項目は再測定する。 |
| A-02 | 既定配線と設定の試験。設定欠落・未知キー・不正パスを与え、正常系ではテスト用の呼出し先から引数と入力を観測。 `node --test --test-name-pattern=Issue5-A-02 test/hub/e2e.test.ts`（待受けあり、統括が測定） | 2節の strict 検証、注入の優先、本線ごとの名義、起動係の固定引数と検査保存を確認。実 sudo は不要。 |
| A-03 | 4 CLI の引数・書出し・起動順をテスト用ポートで観測。 `node --test --test-name-pattern=Issue5-A-03 test/hub/e2e.test.ts`（待受け不要） | 3節の順序、接続先・0600の設定・AGY の除外、トークンの受渡しが一致。全 CLI で `default` なら `--model` を省略し、ほかの名なら `--model <名>` を3節の位置に渡すことを確認。固定の試験トークンが argv・brief・操作記録・例外とログに出ず、書出し失敗時に起動しない。 |
| A-04 | MCP と画面の待受けを伴う通常終了・画面ポート競合の試験。 `node --test --test-name-pattern=Issue5-A-04 test/hub/e2e.test.ts`（待受けあり、統括が測定） | 両方ともループバックのみ。合言葉の末尾 LF 除去、認証から `session_ref` への投影、画面終了がサービス資源の解放に先行すること、開始失敗時に MCP が閉じることを確認。 |
| A-05 | Issue 2 の既存試験（`node --test --test-name-pattern=A-06 test/hub/stamps.test.ts`、待受け不要）と、成立後の同一 POST を再送する試験。 `node --test --test-name-pattern=Issue5-A-05 test/hub/e2e.test.ts`（待受けあり、統括が測定） | 6節の再送条件が成立。承認件数と承認遷移は各1件。 |
| A-06 | 差し戻しが自然に起きなかった場合は、隔離した自動試験で実行。実 `createLauncherPort`・`createHubGitPort`、試験用の起動係と偽 CLI を使い、一時領域内の実 Git と実 HTTP で確認する。sudo は不要。 `node --test --test-name-pattern=Issue5-A-06 test/hub/e2e.test.ts`（待受けあり、統括が測定） | 初回の不合格と製造への差し戻し、製造の新しい起動世代、再納品・再検査、新しい納品版に対する合格をそれぞれ台帳と応答で確認。 |
| A-07 | `git diff --check` と `rg -n -e "/Users/" -e "/home/" -e "/private/" -e "file://" src test docs/setup/e2e-run.md`（待受け不要） | 差分検査は終了コード0、検索は該当なしの終了コード1。対象ファイルの存在と、変更箇所に固定の個人パス・ホームディレクトリ名がないことも確認する。 |
| A-08 | Issue 3 の 1b の回帰テスト。試験用の起動係が `started` を返した後、終端フレームを送らずに閉じる（実 sudo・待受け不要）。 | 受信した PGID と開始時刻でグループ終了を依頼した後、起動ポートが `internal` を返す。 |
| A-09 | 設計・製造の納品、合格・不合格の判定、固定時計で同時刻に作った自由投稿、結合候補の重複、ページ境界を含む盤面を取得する。 `node --test --test-name-pattern=Issue5-A-09 test/hub/mcp.test.ts`（待受け不要） | 統括と担当の `thread` で共通の投稿は同じ形で返り、投稿順、カーソル、要約の索引を保つ。追加項目の出所と順序が8.1節に一致し、納品版と先頭のパスで承認依頼の照合を通る。合格・不合格とも対応する対象版を返す。自由投稿（`post_message(kind: 'delivery')` または `post_message(kind: 'verdict')`）にハブ確定の追加項目が混ざらず、いずれかの側で候補が複数ならページをまたいでも結合由来の項目を省略する。担当の `my_queue` には統括宛ての納品・判定投稿とそれらの追加外部項目が漏れず、担当宛ての参照付き投稿と対応する外部項目・索引が出る。 |
| A-10 | umask 077、`core.sharedRepository` 未設定の一時本線で、実 `createHubGitPort` の `fetchDelivery` と `advanceWorkBranch` を実行し、別に Git の `spawn` 失敗も起こす。 `node --test --test-name-pattern=Issue5-A-10 test/hubgit/hubgit.test.ts`（待受け不要） | (a) 新規オブジェクト、納品参照、作業ブランチ参照 `refs/heads/noraneko/<作業番号>` と各親ディレクトリ（`refs/heads/noraneko/` を含む）が `o+rX` かつ `go-w` を満たし、本線の設定は未設定のまま。(b) ハブの umask はポート作成前後、Git 正常実行後、`spawn` 失敗後のいずれも 077。(c) 正常・失敗の各経路の後で新規作成する台帳 WAL・SHM と検査ログにグループ・その他ユーザーの権限が付かない。 |
| A-11 | クローン作成エラーと HEAD の不一致を別々に起こす。 `node --test --test-name-pattern=Issue5-A-11 test/hub/e2e.test.ts`（待受け不要） | 各失敗につき既存の操作記録と、統括・監督の両方を宛先とする当該チケットの `notice` 1件を確認する。通知要約には記録と同じ失敗条件があり、外部エラー生文を含まず、担当 CLI は起動しない。 |
| A-12 | 設計・製造・検収の起動時に生成される固定指示を確認し、担当として MCP の盤面を呼ぶ。 `node --test --test-name-pattern=Issue5-A-12 test/hub/e2e.test.ts`（待受けあり、統括が測定） | 3相とも8.1節4項の指示が入り、束縛先の `thread` と `my_queue` を取得できる。統括用の入力は引き続き `orchestrator_scope_forbidden` になる。 |
| A-13 | 検収起動時の固定指示を確認し、記載どおりの合格・不合格入力をそれぞれ有効な検収起動から MCP に送る。 `node --test --test-name-pattern=Issue5-A-13 test/hub/e2e.test.ts`（待受けあり、統括が測定） | 8.1節5項の必須項目と分岐が指示に揃い、両入力が `invalid_input` で拒否されず判定が成立する。 |

| 番号 | 実機 | 合格条件 |
|---|---|---|
| M-01 | 4・5節の起動・通常ルートと6節の条件1の Git 照合（MCP・画面の待受けあり） | 4 CLI の担当で完了し、独立性を実機証拠と現行判定で確認。自然な差し戻しの記録、または実機での未発生の記録と A-06 の結果が揃う。 |
| M-02 | 6節の条件2。[設置手順5節](../setup/launcher-setup.md) の実機01〜07のコマンドを `--items 02-04` に変更して実行（ハブ・画面の待受け不要） | 受注者の本線書込みと push が OS に拒否される。 |
| M-03 | 6節の条件3の `sudo … curl`（画面の待受けあり） | 合言葉なしで判子を押せず、台帳が変わらない。 |
| M-04 | 6節の条件4。監督の実 HTTP 操作、または `node --test --test-name-pattern=Issue5-M-04 test/hub/e2e.test.ts`（待受けあり、統括が測定） | 実 HTTP の MCP が有効な製造識別子での検収判定を `forbidden`（`role_forbidden`）で拒否し、判定記録が増えない。どちらの方法でも証拠が揃わなければ未検証とする。 |
| M-05 | 6節の読取り専用 DB コマンド（待受け不要） | 試行で追記した承認記録を含む連鎖の検証が成功する。 |
| M-06 | 6節の Issue 2 A-06。ブラウザーの開発者ツールで承認 POST を再送（MCP・画面の待受けあり） | 成立済みの判子の再送後も同じ承認記録1件。 |
| M-07 | 4節の起動コマンドと5節の停止・片付けを実行し、実機記録を照合（起動時は MCP・画面の待受けあり） | 監督向けコマンドを両シェルで評価できる。待受けと当該試行の起動グループは終了し、停止を確認できた起動の接続設定と `brief.json` が片付く。記録に秘密・個人パスがない。 |
| M-08 | 5節の実機10を `--copilot-model "$NRK_COPILOT_MODEL"` つきで起票前に再実行（ハブ・画面の待受け不要）。 | 監督が登録した名を指定して Copilot が起動し、実機10が合格する。確認した指定名と観測結果が実機記録に揃う。 |
| M-09 | 2回目の通しで統括を4節どおりに起動する。 | 監督から納品版・パス・設計本文・判定の伝言を受けず、盤面と `git show` だけで必要な情報を確認し、承認依頼と `declare_mergeable` が成立する。受理された版と承認依頼が参照した設計書を照合し、合格判定と製造納品のハブ側の版が宣言の版と一致することを確認する。統括の操作の後（手動マージの前）に、監督が本線で `git status --porcelain`（出力なし）と `git branch --show-current`（`main`）を見て、作業ツリーとブランチが変わっていないことを確かめる。 |
| M-10 | 2回目の通しで新しい試験用本線を使い、監督が起票前に本線で `git config --get core.sharedRepository` を実行し、出力が空で終了コード1（未設定）であることを記録する。 | 設計版の取込みと承認後、受注者による製造クローンが成功し、製造担当が受注できる。 |
| M-11 | 2回目の通しで担当の `get_board` の呼出し有無と結果を、ツール名と応答の成否を実機で観測して起動ごとに記録する。 | 呼出しがあれば拒否されず、束縛先の盤面が返る。担当の `get_board` の拒否が `operation_log` に0件であることを確かめ、呼ばなかった担当は「未呼出」と記録し、該当する相の A-12 の合格を根拠とする。 |

## 8. 不具合の扱いとずれ

配線・引数・手順の本 Issue 固有の不具合は、この PR で直して該当項目と影響を受ける通しを再検証する。先行 Issue の契約・権限・状態機械に起因するものは、再現条件、証拠、影響する受け入れ番号を記録して統括から首席に相談する。通しの成立に必須で最小の修正が可能なら、この PR で扱うかを相談し、それ以外は別 Issue とする。設計が矛盾または実現不能なら、その箇所の製造を止めて報告する。

- Issue 3 の 1b は監督の決定により、この PR で修正する。[Issue 3 設計書7節](issue-3-launcher-delivery.md#7-取決めへの申し送り)（323行）の要求に従い、`src/hubgit/launcher-port.ts` の `close` 処理で、`started` の後に終端フレームなしで起動係が閉じたとき、受信済みの PGID と開始時刻があれば、その値でグループ終了を依頼してから `internal` を返す。A-08 を追加する。
- Issue 3 の 1c（`started` 前の出力が背圧の集計に入らない）は監督の決定により見送り、実機記録の関連 Issue 欄に残す。
- 基本設計書の表D8-7は差し戻しを段階2に置く。最初に作る範囲の1節は今回の通しに差し戻し1回を含める。今回は自然な差し戻しを記録し、未発生時は9節1項に従う。
- 基本設計書6.6の Codex の権限案は `workspace-write`。Issue 3 実機09ではコミットができず、監督の判断で `danger-full-access` を採用した。Claude Code・Copilot・AGY の権限や読込み制御も、基本設計の案全体ではなく Issue 3 の検証済み引数の範囲とする。
- 基本設計書6.6は編成表のモデルを引数で渡す。今回は3節に従い、`default` の枠は既定のモデルで起動し、検収のモデルは引数で明示する。
- 判子は最初に作る範囲と Issue 4 のループバック・合言葉方式。基本設計書の PIN・端末ペアリングは後の範囲。

### 8.1 通しの1回目を受けた修正【設計案】

[実機記録6節](../poc/issue-5-e2e.md#6-通しの1回目の結果2026-12-10) を受け、監督の決定により次の5件をこの PR で直す。

1. **盤面の投稿項目**。現行の `BoardPostSummary`（`src/contracts/mcp-tools.ts:333`）と投影（`src/hub/board.ts:182-224`）は本文の索引だけを返す。承認依頼は最新の有効な設計納品の `deliveries.delivery_commit` と対応する投稿の `refs[0].path` を照合する（`src/hub/operations.ts:2397-2410`）。統括の `thread` と担当の `thread`・`my_queue` は現行どおり同じ投影を使い、同じ投稿の形を返す（`src/hub/operations.ts:2248-2298`）。投稿の表示範囲とページングは現行どおりとする。
   - 納品投稿の結合は、`posts.kind = 'delivery'`、`posts.author_kind = 'hub'`、`author_ref` が `^delivery:([1-9]\d*)$` に一致し、取り出した ID が同じ `ticket_id` の `deliveries.kind = 'deliverable'` の行の `id` と一致する場合に限る。その行の `phase` と `delivery_commit` を `hub.posts` に追加し、報告は `report_json` から取得する（`src/hub/operations.ts:1388-1434`）。
   - 判定投稿の候補は `posts.kind = 'verdict'`、`posts.author_kind = 'assignee'`、`author_ref` が正の整数の10進文字列（`^[1-9]\d*$`）、`to = ['orchestrator']`、参照が `{ commit }` だけを持つ単一要素の配列である投稿に限る。同じ `ticket_id`、担当 ID（`author_ref` と `assignee_id`）、時刻（`at`）、コミット（参照の `commit` と `deliveries.delivery_commit`）が一致する `deliveries.kind = 'verdict'` の行を候補とする。不合格行の `declared_commit` は NULL で、対象版は `delivery_commit` に入る（`src/hub/operations.ts:1929-1940`）。
   - 判定は行側の候補が1件かつ投稿側の同一条件の候補も1件のときだけ結合する。投稿側の一意性は宛先フィルタやページ切出し前の同一チケット全体で確認する。結合時は判定行の `delivery_commit`、`verdict`、値がある場合の `proposed_return` を `hub.posts` に追加し、`findings_json` があれば外部項目に出す。結合先がない場合や自由投稿との競合を含め候補が一意でない場合は、結合由来の項目をすべて省略する。自由投稿には通常の要約と該当する投稿参照だけを出す。
   - `BoardPostSummary` の `.strict()` を維持し、次の任意キーを追加する。対象外や値がないときはキーを省略し、`null` は出さない。

   | 追加キー | zod 型 | 対象 |
   |---|---|---|
   | `phase` | `Phase.optional()` | 結合した納品。設計納品と製造納品の識別に使う |
   | `delivery_commit` | `Commit.optional()` | 結合した納品・判定 |
   | `verdict` | `z.enum(['pass', 'fail']).optional()` | 結合した判定 |
   | `proposed_return` | `z.enum(['building', 'designing']).optional()` | 値がある結合済みの判定 |
   | `refs_external_index`、`findings_external_index`、`verification_done_external_index`、`not_verified_external_index` | それぞれ `z.number().int().nonnegative().optional()` | 下表の外部項目を出すとき |

   - `external` には既存の要件・受入条件・ページ内全投稿の要約 `post:<id>` を従来どおり並べ、その後ろにページ内投稿順で追加項目を置く。同一投稿内は `refs`、`findings`、`verification_done`、`not_verified` の順とする。各索引は応答全体に対する0始まりで、既存の `external_index` は従来の要約を指す。納品報告の該当する配列は空でも出す。追加対象は MCP の盤面で、UI の `StampService.getBoard`、`projectUiBoard`、`BoardOutputPost` は対象外とする。

   [Issue 2 の外部由来の出所の表](issue-2-hub-core.md#51-読取りの投影) への追加仕様を次に示す。出所の値はデータとして扱う。

   | 内容 | `source` | `author_kind` | `untrusted_text` | 投稿の索引キー |
   |---|---|---|---|---|
   | 投稿の参照 | `post:<投稿ID>:refs` | 参照を記した投稿者。納品・判定では `assignee`、その他は投稿行の値 | `posts.refs_json` の空でない配列を順序どおりに JSON 文字列化。各要素に保存されたパス・コミットを出す | `refs_external_index` |
   | 判定の指摘 | `post:<投稿ID>:findings` | `assignee` | `findings` の配列を JSON 文字列化 | `findings_external_index` |
   | 納品で確認したこと | `post:<投稿ID>:verification_done` | `assignee` | `verification_done` の配列を JSON 文字列化 | `verification_done_external_index` |
   | 納品で未確認のこと | `post:<投稿ID>:not_verified` | `assignee` | `not_verified` の配列を JSON 文字列化 | `not_verified_external_index` |

   納品・判定の参照にはハブが付けたコミットも含まれるため、参照全体を外部項目として扱う。参照の情報源は `posts.refs_json` に限り、`report.refs` と `subagents_used` は投影対象外とする。承認依頼とマージ可能宣言の版にはハブ側の `delivery_commit` を使う。納品報告の配列は `src/contracts/common.ts:159-160` の契約に従う。

2. **監督側 Git の書込み権限**。ハブは起動時に `process.umask(0o077)` を設定し、停止時または起動失敗時に元に戻す（`src/hub/main.ts:365,482,539`）。通しの1回目は Git が 077 を引き継ぎ、取り込まれたオブジェクトと参照を受注者が読めず製造クローンが失敗した。書込み呼出しに限り `-c core.sharedRepository=0644` を Git のサブコマンドより前に渡す案を採る。対象は `fetchDelivery` の `fetch` と `update-ref`（一時参照の削除を含む）、および `advanceWorkBranch` の `update-ref` とする。読取り用の `runHubGit` や `runHubGitWithCwd` には付けない。設定の効力を各 Git 子プロセスに限定でき、プロセス全体の umask を緩めた間に台帳や検査ログの並行書込みに影響する余地をなくせるため、この方式を選ぶ。本線の `.git/config` に保存せず、ハブ稼働中の umask は 077 のまま切り替えない。対象の Git 版で新規オブジェクト・参照と各親ディレクトリの権限を A-10 で確かめる。
3. **クローン失敗の通知**。`create_clone` の失敗と HEAD の不一致は現行では操作記録だけに残る（`src/hub/jobs.ts:889-904`）。操作記録と同じトランザクションで、既存の通知（同ファイル269行付近）と同じ形のハブ投稿を当該チケットに1件追加する。`kind: 'notice'`、宛先は `orchestrator` と `supervisor`、参照は空とし、要約でクローン作成の失敗と記録上の失敗条件を知らせる。条件名には操作記録上の値だけを使い、`createRes.error.message` など外部エラーの生文は要約に含めない。やり直しの操作は追加しない。復旧は範囲外とする。
4. **担当の盤面の呼び方**。道具一覧では統括と担当に共通の `GetBoardShape` が出る（`src/contracts/mcp-tools.ts:312` 付近、`src/hub/mcp.ts:85-90`）。担当が統括用の入力で呼ぶと `orchestrator_scope_forbidden` になる（`src/hub/mcp.ts:129-140`）。3相の固定指示（`src/hub/jobs.ts:52` 付近）に「`get_board` は `scope=thread` か `scope=my_queue` で呼び、`work_no` と `project` は渡さない」と加える。役割別の入力検証と拒否は維持する。
5. **検収の判定入力**。通しの1回目に Copilot の入力が1回 `invalid_input` で拒否された。道具の説明は名前だけで（`src/hub/mcp.ts:88`）、一覧の平たい型だけでは分岐ごとの必須項目が伝わらない（`src/contracts/mcp-tools.ts:185-215`）。同じ固定指示の検収用に次の1行を加える。「`submit_verdict` は `idempotency_key` と `verdict` が共通で必須です。 `pass` では `target_commit` と `summary`、`fail` では `findings`（`title` と `detail` を持つ1件以上の配列）と `proposed_return`（`building` か `designing`）を渡し、他方の項目は入れないでください。」

## 9. 監督の決定と先送り【設計案】

1. **監督の決定**　差し戻しが自然に起きなかった場合は、実機で未発生と記録し、隔離した自動試験 A-06 で確かめる。通しのやり直しは行わない。
2. **監督の決定**　統括は Claude Code、設計は Codex、製造は AGY、検収は Copilot の現行割当とする。入替え案は見送る。検収は監督が `NRKAZClaudeWorkers/` 配下に構成した Claude Opus 5.5 を `--model` で指定する。起票前に5節の実機10を通し、`model_table` の登録と現行の独立性判定で編成が成立することを確認する。
3. 【未決・先送り】運用向けの既定モデルの固定、CLI 更新への追随や診断の自動化、長期運用の監視・復旧、次段階に進む試行回数。
4. 【先送り】Copilot の API 鍵は受注者側の構成ファイルに直接書かれている。運用開始までの課題で、今回は範囲外とする。鍵は読まず、写さず、記録にも出さない。
5. **監督の決定**　通しの1回目を受けた修正5件をこの PR で扱い、次の通しでは統括を試験用本線のフォルダーで起動する。監督の原文「5件をまとめて直してください。また、パスがわかれば本線のフォルダーで起動できます。」 今回は監督が初期コミットを作った新規試験用本線の1件目に限る暫定運用とする。次段階では本線の外から成果を読む手段（ハブの読取り口など）に移す。具体的な読取り方式は先送りとする。
6. **監督の決定**　2回目の通しで M-11 は不合格（Copilot の `get_board` の最初の1回が拒否）。合格条件は変えず、直し（担当ごとに道具の入力の形を分けて見せる）は見送り、次の段階へ回す。`submit_verdict` の最初の1回の拒否も同じ扱い。監督の決定「はい、見送る」
