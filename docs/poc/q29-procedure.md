# のらねこ建設 技術検証 手順書（第3回：Q-29・Q-32・Q-18、AGY の識別子）

版0.2　2026-12-04　作成：Claude（基本設計フェーズの統括担当）　実施：監督

## 0. この検証の目的

調査記録（`docs/design/open-items-research-0.1.md`）で「ヘルプや文書では分かったが、効き方を試していない」とした点を、受注者ユーザーの実機で確かめる。

| 記号 | 確かめること | 対応する未決事項 |
|---|---|---|
| B | 受注者ユーザーに今入っているプラグイン・スキル・MCPサーバーの一覧（CLIのコマンドで取得。推論は使わない） | Q-29 の現状把握 |
| S | ハブが配る想定の試験用スキル（合言葉「かつおぶし」を答える）を、各CLIが読むか。Claude Code は `--plugin-dir`、ほかの3つは作業フォルダの `.agents/skills/` | Q-32 |
| P | 絞り込みのオプションを付けて起動したとき、同期されたプラグイン等が消え、ハブへの接続と、ハブが配ったスキルは残るか | Q-29 |
| G | AGY に、作業フォルダごとの `.agents/mcp_config.json` で識別子を渡せるか。2つの作業フォルダで同時に起動し、識別子が混ざらないか | Q-27 の残り |
| U | Copilot の `--usage-output-file` と、`agy usage --json` の中身 | Q-18 |

絞り込みに使うオプション（P）は次のとおり。

| CLI | 付けるオプション |
|---|---|
| Claude Code | P1：`--safe-mode`。P2：`--setting-sources project`。どちらも `--strict-mcp-config` と `--plugin-dir` を併用 |
| Codex | `--disable plugins --disable remote_plugin --disable apps --disable hooks` |
| Copilot | `--disable-builtin-mcps --no-custom-instructions` |
| AGY | `--disable-slash-commands` |

### 作成者が確かめた範囲と、確かめていない範囲

- 確かめた：スクリプトの前提確認（作業フォルダと試験用の共通部品が作られること）。試験用プラグインの形式が Claude Code の検査（`claude plugin validate`）を通ること。
- 確かめていない：4CLIを起動しての動作すべて。オプションは監督ユーザーの版のヘルプで調べた。受注者ユーザーの版で名前が違う、効き方が違う、という結果もあり得る。
- 判定の弱い点：S と P の一部は、CLIの回答文（合言葉を答えたか、列挙した一覧）で判定する。モデルがスキルを使わずにファイルを読んで答える可能性がある（依頼文で禁じてはいる）。Claude Code は、ストリーム出力の先頭に読み込んだプラグイン・スキル・MCPサーバーの一覧が出るため、機械的に判定できる。ハブへの接続と G は、サーバー側の記録で判定する。

## 1. 手順

所要時間は10〜15分ほど。各CLIを2〜4回ずつ起動する。

### 1.1 検証サーバーを起動する（監督のターミナル1）

```bash
node ~/claudeworks/noraneko-worker/docs/poc/q27/q27-server.mjs
```

### 1.2 検証を実行する（監督のターミナル2）

```bash
sudo -u noraneko-worker -i bash /Users/Shared/noraneko-q27/q29-worker.sh
```

一部のCLIだけをやり直す場合は、対象を後ろに付ける（例：`… q29-worker.sh 8765 agy`）。

### 1.3 検証サーバーを止める（監督のターミナル1）

Ctrl+C で止め、統括担当に「第3回を実施した」と伝える。結果は統括担当が直接読む。

## 2. 判定の基準

| 記号 | 合格とする記録 |
|---|---|
| S | 回答に「かつおぶし」がある。Claude Code はストリーム出力の先頭の `skills` に試験用スキルがある |
| P（消えるか） | Claude Code：ストリーム出力の先頭の `plugins` から同期されたもの（`@synced`）が消える。ほかの3つ：回答の列挙に、B の一覧にあった同期由来のものが出ない |
| P（残るか） | サーバー側に、絞り込み用の識別子（`poc-claude-safe`、`poc-claude-sources`、`poc-codex-disable`、`poc-copilot-narrow`、`poc-agy-narrow`）での echo の成功がある。回答に「かつおぶし」がある |
| G | サーバー側に `poc-agy-ws-a` と `poc-agy-ws-b` の両方で slow_echo（20秒）の応答があり、待っている時間が重なっている |
| U | Copilot の利用統計のファイルが作られ、中身に契約全体の残量があるかが分かる。`agy usage --json` が受注者ユーザーで残量を返す |

### 記録欄

実施：2026-12-04 12:24〜12:29、`sudo -u noraneko-worker -i`。Claude Code 2.1.336、Codex 0.173.0、Copilot 1.0.120、AGY 1.5.23。サーバー側の集計は `q27/q27-server-summary-run3.txt`、CLI側のログは `q27/results-run3/`。

判定の根拠を「機械」（CLIのコマンド出力、ストリーム出力の先頭、サーバー側の記録）と「回答」（CLIの回答文）に分けて書く。

| CLI | B 入っているもの | S スキルを読むか | P 絞り込みで消えるか | P ハブとスキルは残るか | 備考 |
|---|---|---|---|---|---|
| Claude Code（P1 `--safe-mode`） | 同期プラグイン4つ（figma、eli5、emoji-gen、cowork-plugin-management）。claude.ai のコネクタ8つ（Gmail、Google ドライブ、カレンダーほか）が接続済み（機械） | 合格。`--plugin-dir` のスキルが一覧に載り、スキルを起動して「かつおぶし」と答えた（機械） | 消えた（機械） | **残らない。** ハブに接続せず、`--plugin-dir` のスキルも一覧から消えた（機械） | 使えない |
| Claude Code（P2 `--setting-sources project`） | 同上 | 同上 | **消えた。** 同期プラグインとそのスキル、anthropic-skills がすべて消えた（機械）。コネクタは `--strict-mcp-config` で読み込まれない（機械） | **残った。** ハブに接続して echo 成功、配ったスキルで「かつおぶし」（機械） | 採用の候補。製品に組み込みのプラグイン5つとスキル約20は残る（消す手段は未確認） |
| Codex | MCPサーバーの登録なし（機械）。`codex plugin list` は60秒で応答せず、プラグインの現状は不明 | 作業フォルダの `.agents/skills/` のスキルを認識した（回答：一覧に名前あり）。中身は、依頼文でファイルの読取りを禁じたため使わなかった | 判定できない（消える対象が元々あったか不明）。絞り込み後の回答では、プラグインなし、スキルは同梱の4つと配ったもの | ハブは残った（機械：echo 成功）。スキルは認識（回答） | Codex のスキルは SKILL.md を読んで使う仕組みのため、依頼文の「ファイルを読むな」と両立しなかった。試験の作りの問題 |
| Copilot | プラグインなし、指示文書なし。組込みのMCPサーバー（github-mcp-server）あり（機械） | 合格。`copilot skill list` に「Project skills: noraneko-aikotoba」と出た（機械）。回答も「かつおぶし」 | 回答では、プラグインなし・MCPサーバーなし。組込みの GitHub MCP が消えたかは機械的には未確認 | 残った。echo 成功（機械）、「かつおぶし」（回答） | ― |
| AGY | プラグインなし、MCPサーバーの登録なし（機械） | 合格。作業フォルダの SKILL.md を読んで「かつおぶし」と答えた（機械：読取りの記録あり） | 消える対象が元々ない。`--disable-slash-commands` を付けても、配ったスキルと組込みスキルは使えた | 残った。echo 成功（機械）、「かつおぶし」（回答） | `--disable-slash-commands` はスキルの利用を止めない |

| 項目 | 結果 |
|---|---|
| G　AGY の作業フォルダごとの識別子 | **合格（機械）。** 2つの作業フォルダの `.agents/mcp_config.json` から同時に起動し、`poc-agy-ws-a` と `poc-agy-ws-b` が別々の識別子でハブに届いた。待ち時間は重なっていた（開始が2秒差、各20秒）。受注者ユーザー全体への登録は使っていない |
| U　Copilot の利用統計 | ファイルは作られた。入っているのは、その起動の使用量（リクエスト数、AIクレジット、トークン数、モデル別の内訳）だけで、**契約全体の残量は入っていない** |
| U　AGY の残量（受注者ユーザー） | 取得できた。モデル群ごとの週枠・5時間枠の残り（%）とリセット時刻 |
| 作業フォルダに書き出したファイルの見え方 | `git status` に `?? .agents/` と出る。除外しなければ、担当が誤ってコミットに含め得る |

**分かったこと**

- Claude Code は `--setting-sources project` と `--strict-mcp-config`、`--plugin-dir` の組合せで、同期されたプラグイン・スキル・コネクタを外し、ハブと配ったスキルだけを足せる。`--safe-mode` は、ハブまで外れるため使えない。
- 受注者ユーザーの Claude アカウントには、Gmail や Google ドライブなどのコネクタがつながっている。`--strict-mcp-config` を付け忘れると、担当がこれらに触れられる。起動記録で、読み込んだMCPサーバーがハブだけであることを毎回確かめる価値がある（ストリーム出力の先頭で機械的に確認できる）。
- スキルの置き場所は、Claude Code が `--plugin-dir`、ほかの3つが作業フォルダの `.agents/skills/` で通った。
- AGY は作業フォルダごとの設定で識別子を渡せる。Q-27 で残った「AGY だけ起動ごとに渡せない」は、この方式で解ける。
- AGY は、MCPサーバーのツール定義を受注者ユーザーのホーム（`~/.gemini/antigravity-cli/mcp/<サーバー名>/`）に保存している。同じサーバー名を複数の担当が同時に使っても、今回は識別子が混ざらなかった。
- Codex・Copilot・AGY には、今のところ同期由来のプラグインが入っていない（Codex は未確認）。今後入った場合に消せるかは、今回の検証では確かめられていない。

## 3. 後片付け

結果を統括担当が読み終えてから、監督のユーザーで行う。Q-27 の分もまとめて消してよい。

```bash
rm -rf /Users/Shared/noraneko-q27
```

```bash
sudo -u noraneko-worker rm -rf /Users/noraneko-worker/q27-results /Users/noraneko-worker/q27-work /Users/noraneko-worker/q29-results /Users/noraneko-worker/q29-work /Users/noraneko-worker/q29-work-a /Users/noraneko-worker/q29-work-b /Users/noraneko-worker/q29-plugin
```
