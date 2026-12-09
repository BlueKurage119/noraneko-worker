# のらねこ建設 技術検証 手順書（Q-28）

版0.2　2026-12-04　作成：Claude（基本設計フェーズの統括担当）　実施：監督

## 0. この検証の目的

要件定義書1.0の未決事項 Q-28「GUIアプリから常駐ハブへの中継の要否と方式」を決める材料を得る。監督が統括担当を呼ぶアプリは **Claude Desktop** と **Antigravity（IDE）** が主になる（監督 2026-12-04）。この2つから、ハブと同じ Streamable HTTP の検証サーバーへつなげるかを確かめる。

統括担当と常駐セッションは監督のユーザーで動く（BR-063）。この検証は、すべて監督のユーザーで行う。

| 番号 | アプリと経路 | 確かめること |
|---|---|---|
| A | Claude Desktop のコードタブ（Claude Code のセッション）から、HTTP で直接 | 中継なしでつながるか |
| B | Claude Desktop のチャット画面から、stdio の中継を通して | 中継でつながるか |
| C | Antigravity（IDE）から、HTTP で直接 | 中継なしでつながるか |
| D | Antigravity（IDE）から、stdio の中継を通して | C がだめな場合だけ実施 |

各経路で、`echo`（すぐ返る）と `slow_echo`（75秒、300秒）を呼ぶ。常駐セッションはハブの応答を長く待つ（`wait_for_event`、REQ-042）ため、待てる長さも確かめる。

## 1. 検証の道具

| 道具 | 置き場所 | 状態 |
|---|---|---|
| 検証サーバー `q27-server.mjs` | `docs/poc/q27/` | Q-27 で使ったものと同じ |
| stdio の中継（試作）`q28-relay.mjs` | `docs/poc/q27/` | 作成者が動作を確かめた（下記） |

中継は、アプリからコマンドとして起動され、受け取ったツール一覧の取得とツール呼出しをハブへそのまま転送する。起動識別子は、中継の引数で受け取り、ハブへ Authorization ヘッダーで渡す。

作成者が確かめた範囲：中継を試験用のプログラム（`relay-test.mjs`）から stdio で起動し、ツール一覧の取得、`echo`、`slow_echo`（3秒）が検証サーバーまで届いて応答が返ること、無効な識別子では中継が接続できずに終了することを確認した。GUIアプリからの起動は確かめていない。

設定ファイルの現状（2026-12-04 に名前だけ確認）：Claude Desktop の設定ファイルに登録済みのMCPサーバーはない。Antigravity の設定ファイルは空（0バイト）である。

## 2. 手順

### 2.1 検証サーバーを起動する（ターミナル）

```bash
node ~/claudeworks/noraneko-worker/docs/poc/q27/q27-server.mjs
```

### 2.2 経路A：Claude Desktop のコードタブから直接

ターミナルで、このプロジェクトのフォルダに登録する（このフォルダのセッションだけに効く）。

```bash
cd ~/claudeworks/noraneko-worker && claude mcp add --transport http --scope local noraneko-poc http://127.0.0.1:8765/mcp --header "Authorization: Bearer poc-desktop-code"
```

Claude Desktop のコードタブで、このフォルダの **新しいセッション** を開き、次を1つずつ頼む。

> noraneko-poc の echo ツールに「にゃーん」を渡して、返ってきた文字列をそのまま答えて。

> noraneko-poc の slow_echo ツールに text「にゃーん」、seconds 75 を渡して、返ってきた文字列をそのまま答えて。失敗したらやり直さず、エラーの文面をそのまま答えて。

> 同じく seconds 300 で呼んで。

### 2.3 経路B：Claude Desktop のチャット画面から中継を通して

Claude Desktop の設定ファイル `~/Library/Application Support/Claude/claude_desktop_config.json` の `mcpServers` に、次の1件を足す（設定画面の「開発者」→「設定を編集」からも開ける）。

```json
"noraneko-poc-relay": {
  "command": "/usr/local/bin/node",
  "args": [
    "/Users/<監督>/claudeworks/noraneko-worker/docs/poc/q27/q28-relay.mjs",
    "http://127.0.0.1:8765/mcp",
    "poc-desktop-chat"
  ]
}
```

Claude Desktop を終了して開き直す。チャット画面の新しい会話で、2.2 と同じ3つを頼む（サーバー名は noraneko-poc-relay）。

アプリの再起動で、開いているセッションは一度閉じる。統括担当（このチャット）とのやり取りが途中の場合は、区切りのよいところで行う。

### 2.4 経路C：Antigravity（IDE）から直接

`~/.gemini/config/mcp_config.json` を次の内容にする（IDE の MCP サーバーの管理画面から「設定ファイルを開く」でも開ける）。

```json
{
  "mcpServers": {
    "noraneko-poc": {
      "serverUrl": "http://127.0.0.1:8765/mcp",
      "headers": { "Authorization": "Bearer poc-agy-ide" }
    }
  }
}
```

IDE の MCP サーバーの一覧を更新し、noraneko-poc が表示されることを確かめる。エージェントの新しい会話で、2.2 と同じ3つを頼む。

この設定ファイルは、監督のユーザーの AGY（CLI）とも共用である。検証が終わったら元に戻す（5章）。

### 2.5 経路D：Antigravity（IDE）から中継を通して（C がだめな場合だけ）

2.4 の `noraneko-poc` を、次の内容に差し替える。

```json
"noraneko-poc": {
  "command": "/usr/local/bin/node",
  "args": [
    "/Users/<監督>/claudeworks/noraneko-worker/docs/poc/q27/q28-relay.mjs",
    "http://127.0.0.1:8765/mcp",
    "poc-agy-ide-relay"
  ]
}
```

### 2.6 検証サーバーを止める

Ctrl+C で止める。集計は `docs/poc/q27/q27-server-summary.txt` に保存される。統括担当に「Q-28 を実施した」と伝える。アプリ側で出たエラーの文面があれば、それも伝える。

## 3. 判定の基準

サーバー側の集計で、識別子ごとに判定する。

| 経路 | 識別子 | 合格とする記録 |
|---|---|---|
| A | `poc-desktop-code` | echo の成功、slow_echo（75秒、300秒）の応答 |
| B | `poc-desktop-chat` | 同上 |
| C | `poc-agy-ide` | 同上 |
| D | `poc-agy-ide-relay` | 同上 |

「相手が打ち切った」又は「待機中」のままなら、そのアプリの待ち時間の上限がその秒数より短い。

### 記録欄（統括担当が結果から埋める）

| 経路 | アプリの版 | echo | slow_echo 75秒 | slow_echo 300秒 | 備考 |
|---|---|---|---|---|---|
| A　Claude Desktop コードタブ・直接 | claude-code 2.1.334（claude-desktop） | 合格 | 合格 | 不合格。応答も進捗もない状態が300秒続くと打ち切る（`sent no response or progress for 300s; aborting`）。ハブはちょうど300秒で応答を返したが、アプリは同時に打ち切った | 中継なしでつながる。エラー文によれば、サーバーごとの `timeout`（ミリ秒）又は環境変数 `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT` で延ばせる（未確認）。進捗の通知を送れば打ち切られない可能性がある（未確認） |
| B　Claude Desktop チャット・中継 | ― | 未実施 | 未実施 | 未実施 | 監督がチャット画面を使わないため省略した（監督 2026-12-04）。中継の試作は試験用プログラムからの動作だけ確認済み |
| C　Antigravity IDE・直接 | 未記入（User-Agent は Go-http-client/1.1） | 合格 | 合格 | 既定では不合格（180秒で打ち切り。`timed out after 3m0s: context deadline exceeded`）。設定に `timeoutSeconds: 600` を足すと合格（300秒待って応答を受け取った） | 中継なしでつながる。待ち時間の上限は設定で延ばせる |
| D　Antigravity IDE・中継 | ― | 不要 | 不要 | 不要 | C が通ったため実施しない |

実施：2026-12-04 12:01〜12:17、監督のユーザー。判定はサーバー側の記録（`q27/q27-server-log.jsonl`）と、アプリが表示したエラーの文面による。

**分かったこと**

- 監督が使う2つのアプリ（Claude Desktop のコードタブ、Antigravity IDE）は、どちらも中継なしで Streamable HTTP のハブへつながり、ヘッダーの識別子で認証を受けられる。
- 既定の待ち時間の上限は、Antigravity IDE が180秒、Claude Desktop のコードタブが300秒（無応答の時間）である。Q-27 で確かめた4CLIは75秒まで待てた（それ以上は未確認）。
- 設計への示唆：長く待つツール（`wait_for_event`）は、アプリ側の設定に頼らず、最も短い上限（180秒）より十分短い時間で一度応答を返し、呼び直させる方式が安全である。

**Q-28 は解消とする（監督の確認、2026-12-04）。** 監督が使う2つのアプリは HTTP で直接つなぎ、stdio の中継は本番の構成に入れない。直接つなげないアプリを使う必要が出た時点で、試作済みの中継を基に追加する。

後片付けは 2026-12-04 に済ませた（3か所の登録を外し、設定ファイルを元に戻した）。

## 4. 結果の扱い

- 直接つながる経路があるアプリ：統括担当の接続は HTTP の直接接続を基本とし、中継は用意しない。
- 中継でしかつながらないアプリ：中継を本番の構成要素とし、基本設計書の「2. 設計方針・システム構成」と「6. 入出力・外部連携仕様」に書く。起動識別子（常駐セッションの参加承認、REQ-042）を中継へどう渡すかを設計で決める。
- 待てる長さ：`wait_for_event` の1回の待ち時間の上限を、確かめられた秒数より短く決める。

## 5. 後片付け

経路Aの登録を外す。

```bash
cd ~/claudeworks/noraneko-worker && claude mcp remove noraneko-poc --scope local
```

経路Bは、設定ファイルから `noraneko-poc-relay` の項目を消し、Claude Desktop を開き直す。

経路C・Dは、`~/.gemini/config/mcp_config.json` から `noraneko-poc` の項目を消す（元は空のファイル）。
