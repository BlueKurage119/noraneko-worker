# のらねこ建設 技術検証 手順書（Q-27）

版0.2　2026-12-04　作成：Claude（基本設計フェーズの統括担当）　実施：監督

## 0. この検証の目的

要件定義書1.0の未決事項 Q-27「ハブと同じ Streamable HTTP 接続での4CLIのMCP呼出しの実機確認」を解消する。前回の技術検証（S17）は stdio 接続だけで確かめた。本番のハブは localhost の Streamable HTTP で待ち受け、起動識別子で認証する（5.8.2、BR-037）ため、次の3点を確かめる。

| 番号 | 確かめること | 設計のどこに効くか |
|---|---|---|
| T1 | 4CLIが、ヘッドレスで Streamable HTTP のMCPサーバーへつなぎ、ツールを呼べるか。起動識別子（Authorization ヘッダー）を、設定ファイルに残さず起動1回ごとに渡せるか | CLIごとの接続方式。つなげないCLIは stdio の中継にする（Q-27 の仮定） |
| T2 | 無効な識別子の呼出しをハブが拒否したとき、CLIがツールを使えずに終わるか | 起動識別子の認証と失効（BR-037、057） |
| T3 | 応答まで75秒かかるツール呼出しを、CLIが打ち切らずに待てるか | 長く待つ呼出し（wait_for_event など）の作り方と、待ち時間の上限 |

T3 は Q-27 の本題ではないが、同じ準備で確かめられ、MCPツールの設計に影響するため加えた。

## 1. 検証の道具

| 道具 | 置き場所 | 動かすユーザー |
|---|---|---|
| 検証サーバー `q27-server.mjs`（公式の MCP SDK 1.32.2 を使用。`echo` と `slow_echo` の2ツール） | `~/claudeworks/noraneko-worker/docs/poc/q27/` | 監督（本番のハブと同じ） |
| 検証スクリプト `q27-worker.sh` | `/Users/Shared/noraneko-q27/`（配置済み） | 受注者（noraneko-worker） |

検証サーバーは 127.0.0.1:8765 だけで待ち受ける。`Authorization: Bearer poc-<名前>` を起動識別子に見立て、それ以外の要求を 401 で拒否する。要求ごとに識別子・操作・ヘッダーの一部を記録し、止めたときに識別子ごとの集計を出す。合否は、CLIの回答文ではなく、このサーバー側の記録で判定する。

CLIごとの識別子の渡し方（スクリプトの中身）は次のとおり。

| CLI | 接続先と識別子の渡し方 | 設定に残るか |
|---|---|---|
| Claude Code | `--mcp-config <起動ごとのJSON>` と `--strict-mcp-config`。JSONに `type: http`、`url`、`headers` を書く | 残らない |
| Codex | `-c mcp_servers.hub.url=…` と `-c mcp_servers.hub.bearer_token_env_var=NORANEKO_LAUNCH_ID`。識別子は環境変数で渡す | 残らない |
| Copilot | `--additional-mcp-config @<起動ごとのJSON>` | 残らない |
| AGY | まず `--settings`（その起動限りの設定）で渡せるかを試す（T0）。次に `agy mcp add --header …` で登録して試し、最後に `agy mcp remove` で取り外す | 登録中だけ残る |

### 作成者が確かめた範囲と、確かめていない範囲

- 確かめた：検証サーバーが curl からの接続・認証・ツール呼出しに正しく応答すること。識別子なしは 401、別の識別子で同じセッションを使うと 403、Host の偽装は 403 になること。スクリプトの前提確認（CLIの有無、サーバーへの到達）が通ること。Codex が `-c` の上書きを「streamable_http、bearer_token_env_var、tool_timeout_sec」として解釈すること（`codex mcp get hub` で確認）。
- 確かめていない：4CLIを実際に起動しての接続。監督のユーザーで権限確認を省いて起動することは BR-039 に反するため、予行していない。各CLIのオプションは、監督のユーザーに入っている版（Claude Code 2.1.327、Codex 0.154.0、Copilot 1.0.105、AGY 1.5.23）のヘルプで調べた。受注者ユーザーの版（S17 時点で 2.1.336、0.173.0、1.0.120、1.5.23）とは違うものがある。
- 特に不確かな点：AGY の `--settings` にMCPサーバーを書けるか（T0。書けなくても検証は続く）、Copilot と Claude Code のJSONの書式が受注者側の版でも通るか。手順どおりに動かないこと自体が検証結果である。

## 2. 手順

所要時間は15〜20分ほど。各CLIを小さな依頼で3〜4回ずつ起動する（利用枠をわずかに使う）。

### 2.1 検証サーバーを起動する（監督のターミナル1）

```bash
node ~/claudeworks/noraneko-worker/docs/poc/q27/q27-server.mjs
```

「検証サーバーを起動した」と表示されたら、そのまま開いておく。

### 2.2 前提を確かめる（監督のターミナル2）

CLIを起動せず、受注者ユーザーから検証サーバーへ届くかだけを確かめる。

```bash
sudo -u noraneko-worker -i bash /Users/Shared/noraneko-q27/q27-worker.sh 8765 preflight
```

「検証サーバー … に届いた」と4CLIの版が表示されればよい。「見つからない」と出たCLIがある場合は、その表示を記録して先へ進む（2.3 の別の方法では見つかる可能性がある）。

### 2.3 検証を実行する（監督のターミナル2）

```bash
sudo -u noraneko-worker -i bash /Users/Shared/noraneko-q27/q27-worker.sh
```

本番のハブも監督のユーザーから受注者ユーザーのCLIを起動するため、この形を基本とする。

認証の失敗（ログインを求められる、キーチェーンを開けない等）で進まないCLIがあった場合は、macOS のユーザー切替えで noraneko-worker として画面にログインし、そのターミナルで次を実行する。どちらの方法で通ったかも結果になる。

```bash
bash /Users/Shared/noraneko-q27/q27-worker.sh
```

一部のCLIだけをやり直す場合は、対象を後ろに付ける。

```bash
sudo -u noraneko-worker -i bash /Users/Shared/noraneko-q27/q27-worker.sh 8765 codex
```

### 2.4 検証サーバーを止める（監督のターミナル1）

Ctrl+C で止める。識別子ごとの集計が表示され、`docs/poc/q27/q27-server-summary.txt` に保存される。

### 2.5 結果を渡す

統括担当（このチャット）に「Q-27 を実施した」と伝える。結果は次の場所にあり、統括担当が直接読む。貼り付けは要らない。

- サーバー側：`~/claudeworks/noraneko-worker/docs/poc/q27/q27-server-summary.txt`、`q27-server-log.jsonl`
- CLI側：`/Users/Shared/noraneko-q27/results/<日時>-noraneko-worker/`

## 3. 判定の基準

サーバー側の集計で、識別子ごとに判定する。

| 項目 | 合格とする記録 |
|---|---|
| T1 接続とツール呼出し | `poc-claude`、`poc-codex`、`poc-copilot`、`poc-agy` のそれぞれに「接続（initialize）1回以上」と「ツール呼出し: echo → 成功」がある |
| T1 起動ごとの渡し方（AGY） | `poc-agy-settings` に echo の成功があれば、AGY も設定に残さず渡せる。なければ登録方式（`agy mcp add`）を前提に設計する |
| T2 無効な識別子の拒否 | 「拒否（401）」に各CLIの User-Agent があり、`invalid-…` の識別子でのツール呼出しがない |
| T3 長く待つ呼出し | `slow_echo（75秒）→ 75秒待って応答を返した` がある。「相手が打ち切った」又は「待機中」のままなら、そのCLIの待ち時間の上限が75秒より短い |

Codex は、既定の待ち時間で打ち切られる場合に備え、待ち時間を300秒に延ばした版（識別子 `poc-codex-t3b`）も試す。

### 記録欄

1回目（2026-12-04 10:45〜10:54、`sudo -u noraneko-worker -i` で実行）。サーバー側の集計は `q27/q27-server-summary-run1.txt`、CLI側のログは `q27/results-run1/`。

| CLI | 版 | 実行方法 | T1 接続・echo | 識別子の渡し方 | T2 拒否 | T3 75秒 | 備考 |
|---|---|---|---|---|---|---|---|
| Claude Code | 2.1.336 | sudo -u | 未確認（やり直し） | 未確認 | 未確認 | 未確認 | スクリプトの誤り。起動ごとのJSONに Copilot 用の `tools` キーを入れたため、Claude Code が設定を無効として読み飛ばした（`invalid_config: tools.0: expected object`）。サーバーへ接続していない |
| Codex | 0.173.0 | sudo -u | 接続・認証・ツール一覧の取得までは成功。ツール呼出しは未達（やり直し） | `-c` の上書きと環境変数で渡せた（設定に残らない） | 合格（401 を2件記録、ツール呼出しなし） | 未確認 | ツール呼出しは Codex 側で止まった（`MCP tool call requires approval, but approval policy is never`）。T1 は応答がないまま240秒で打ち切り。MCPツールの承認の設定が要る（Q-30 に関係） |
| Copilot | 1.0.120 | sudo -u | 合格 | `--additional-mcp-config` で渡せた（設定に残らない） | 合格（401 を4件記録、ツール呼出しなし） | 合格（75秒待って応答を受け取った） | ― |
| AGY | 1.5.23 | sudo -u | 合格 | `--settings` では渡せない（`unknown setting "mcpServers"`）。`agy mcp add --header` の登録方式で渡せた。取外しも成功 | 合格（401 を4件記録、ツール呼出しなし） | 合格（75秒待って応答を受け取った） | 起動ごとの渡し方がないため、同時に動く複数の担当へ別々の識別子を渡す方法を設計で決める必要がある |

1回目で分かったこと（接続方式以外）。

- 4CLIとも `sudo -u noraneko-worker -i` からの起動で認証が通った。
- 4CLIとも Origin ヘッダーを付けてこない。ハブは Origin 付きの要求を一律に拒否してよい（T-03）。
- Copilot と AGY は、接続の最初に新しい版のプロトコルの操作（`server/discover`、版 2026-07-28）を試し、その後 2025-11-25 で接続する。Codex は 2025-06-18 を使う。ハブは複数の版に応じる必要がある。
- Claude Code の受注者ユーザーに、アカウントに同期されたプラグイン（figma、eli5、emoji-gen ほか）が読み込まれている。Q-29 の対象が実際に起きている。
- Claude Code のストリーム出力に、利用率（`rate_limit_event`）と認証の期限（`credential_expires_at`）が含まれる。Q-18、Q-33 の取得元の候補になる。

2回目（スクリプト修正後、Claude Code と Codex だけをやり直す）。修正点：Claude Code 用のJSONから `tools` キーを除いた。Codex に `-c mcp_servers.hub.default_tools_approval_mode="approve"` を足した。要約に各回の終了コードが出ない不具合を直した。

| CLI | T1 接続・echo | T2 拒否 | T3 75秒 | 備考 |
|---|---|---|---|---|
| Claude Code | 合格（`--mcp-config` の起動ごとのJSONで渡せた。設定に残らない） | 合格（401 を2件記録、ツール呼出しなし） | 合格（75秒待って応答を受け取った） | 先に 2026-07-28 の操作を試し、2025-11-25 で接続する。終了時に DELETE を送らない |
| Codex | 合格（承認の設定を足して echo が通った） | 合格（401 を2件記録、ツール呼出しなし） | 合格（待ち時間の設定を変えなくても75秒待てた） | MCPツールの承認の設定（`default_tools_approval_mode="approve"`）が必須 |

2回目は 2026-12-04 11:39〜、`sudo -u noraneko-worker -i` で実行。判定はサーバー側の記録による。

**結論：4CLIとも、ヘッドレスで Streamable HTTP のMCPサーバーへ直接つなぎ、起動識別子で認証を受けてツールを呼べる。stdio の中継は、4CLIの接続のためには要らない。**

**Q-27 は解消とする（監督の確認、2026-12-04）。** 基本設計書の設計入力として本書を参照する。基本設計へ引き継ぐ論点は、Codex のMCPツールの承認設定（Q-30）、AGY で起動ごとに識別子を渡せないこと、75秒を超えて待つ呼出しの上限、プロトコルの版の違いへの対応、の4点である。

## 4. 結果の扱い

- 4CLIとも T1 に合格：全CLIをハブへ直接つなぐ。Q-27 を解消とし、基本設計書の「2. 設計方針・システム構成」と「6. 入出力・外部連携仕様」に接続方式と識別子の渡し方を書く。
- つなげないCLIがある：そのCLIだけ stdio の中継（ハブへ転送する小さな中継プログラム）を挟む。中継は Q-28（GUIアプリからの接続）と共用できるかを併せて検討する。
- T2・T3 の結果：起動識別子の失効時の振る舞いと、長く待つツールの待ち時間の上限（上限より短い間隔で応答を返して呼び直させる方式にするか）を決める材料にする。
- 結果は、基本設計書の設計入力（S17 に続く技術検証の記録）として版と日付を付けて残す。

## 5. 後片付け

結果を統括担当が読み終えてから、監督のユーザーで行う。

```bash
rm -rf /Users/Shared/noraneko-q27
```

```bash
sudo -u noraneko-worker rm -rf /Users/noraneko-worker/q27-results /Users/noraneko-worker/q27-work
```

AGY の登録が残っていないことを確かめる（「hub」が表示されなければよい）。

```bash
sudo -u noraneko-worker -i agy mcp list
```
