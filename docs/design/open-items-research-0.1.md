# のらねこ建設 基本設計 未決事項の調査記録（Q-28・29・32・18）

版0.1　2026-12-04　作成：Claude（基本設計フェーズの統括担当）　状態：監督の確認前

要件定義書1.0 付録Aのうち「作成者が調査」とされた4件の調査結果である。採否は決めていない。基本設計書の各章で【設計案】として出し、監督が確認する。

## 根拠の種類

各項目に、何で確かめたかを付ける。

| 記号 | 意味 |
|---|---|
| 実測 | Q-27 の検証（2026-12-04、受注者ユーザー、Claude Code 2.1.336／Codex 0.173.0／Copilot 1.0.120／AGY 1.5.23）のログで確かめた |
| ヘルプ | 監督ユーザーのCLIのヘルプ出力で確かめた（Claude Code 2.1.327／Codex 0.154.0／Copilot 1.0.105／AGY 1.5.23）。受注者ユーザーの版とは違うものがある。オプションがあることは分かるが、効き方は試していない |
| 文書 | 公式文書を 2026-12-04 に取得した。OpenAI の頁は learn.chatgpt.com へ転送され、後半は要約で読んだため、逐語の確認ではない |
| 未確認 | 確かめられていない。推測を含む |

## Q-29　アカウントに同期されたプラグイン・スキルの混入を防ぐ手段

混入は実際に起きている。Q-27 の実行時、受注者ユーザーの Claude Code に、同期されたプラグイン4つ（figma、eli5、emoji-gen、cowork-plugin-management）とそのスキルが読み込まれていた（実測）。`--strict-mcp-config` を付けても読み込まれる。MCPサーバーは絞れるが、プラグインとスキルは絞れない（実測）。

| CLI | 使えそうな手段 | 根拠 | 注意 |
|---|---|---|---|
| Claude Code | `--safe-mode`：CLAUDE.md、スキル、導入済みプラグイン、フック、MCPサーバー、独自コマンド等をすべて無効にする。認証・モデル選択・組込みツールは通常どおり | ヘルプ | `--mcp-config` で渡したハブまで無効になるかは未確認。CLAUDE.md も無効になるため、規律文書はハブが起動時の指示で渡す前提になる（BR-041 と合う） |
| Claude Code | `--setting-sources`（読み込む設定の種類を絞る）、`--disable-slash-commands`（スキルとコマンドを無効）、`claude plugin disable`（受注者ユーザー側で無効にして残す） | ヘルプ | 同期プラグインを `--setting-sources` で外せるかは未確認 |
| Claude Code | `--bare` | ヘルプ | 使えない。OAuth とキーチェーンを読まず、APIキー認証だけになるため、サブスクリプションで起動できない |
| Codex | `--disable <機能名>`（起動ごと）。機能一覧に `plugins`、`remote_plugin`、`plugin_sharing`、`apps`、`hooks`、`skill_search` がある。スキルは `[[skills.config]]` の `enabled = false`、同梱スキルは `[skills.bundled] enabled = false` | ヘルプ（機能名）、文書（スキルの設定） | どの機能を切れば同期分が消えるかは未確認 |
| Copilot | `--disable-builtin-mcps`（組込みの GitHub MCP を無効）、`--no-custom-instructions`、`COPILOT_HOME`（設定と状態の置き場所を差し替える）、`copilot plugin disable`、`copilot skill disable` | ヘルプ。`--disable-builtin-mcps` は Q-27 で付けて動いた（実測） | `COPILOT_HOME` を差し替えると認証も別になる可能性がある（未確認） |
| AGY | `--disable-slash-commands`（コマンドとスキルの展開を無効）、`agy plugin disable`、`--settings`（その起動限りの設定） | ヘルプ | `--settings` で何を絞れるかは未確認。MCPサーバーは渡せなかった（実測） |

次に確かめること：各CLIで上の手段を付けて起動し、読み込まれたプラグイン・スキルの一覧が空になるかを見る。Claude Code はストリーム出力の先頭（`plugins`、`skills`、`mcp_servers`）で機械的に確認できる（実測）。この確認は、起動記録に「混入なし」を残す仕組み（BR-051）にもそのまま使える。

## Q-32　共通部品（`.noraneko/skills`、`.noraneko/agents`）の各CLIへの変換方法

スキルは4CLIとも「フォルダに SKILL.md を置き、先頭に YAML で name と description を書く」形式で読める。変換はほぼ要らず、置き場所を合わせればよい。

| CLI | スキルを読む場所 | 根拠 |
|---|---|---|
| Claude Code | `--plugin-dir <フォルダ>`（その起動限りでプラグインとして読む）。ほかに `.claude/skills/`、`~/.claude/skills/` | ヘルプ |
| Codex | 作業フォルダからリポジトリの根までの `.agents/skills/`、`~/.agents/skills/`、`/etc/codex/skills` | 文書（要約） |
| Copilot | `.github/skills/`、`.agents/skills/`、`.claude/skills/`、`~/.copilot/skills/`、`~/.agents/skills/`。`--plugin-dir`、`--add-dir`（そのフォルダの `.github/skills` と `.github/agents` を読む） | ヘルプ |
| AGY | 作業フォルダから根までの `.agents/skills/`、`~/.gemini/config/skills/` ほか | 文書 |

- **`.agents/skills/` は Codex・Copilot・AGY の3つが共通で読む**（Claude Code は `--plugin-dir` で渡す）。ハブが起動前に、保持している版の共通部品を作業クローンの `.agents/skills/` へ書き出す案が有力である。
- 作業クローンに書き出したファイルは、コミットに混ざらないようにする必要がある（除外設定、又は納品時の検査）。作業クローン内の版は担当が書き換えられるため、指示として扱うのはハブが保持する版だけという BR-041 の区別を、起動のたびに書き直すことで守る。
- エージェント定義（`.noraneko/agents`）は形式がそろっていない。Claude Code は `--agents <JSON>` で起動ごとに渡せる（ヘルプ）。Copilot は `.github/agents/`（ヘルプ）。Codex と AGY の独自エージェント定義の形式は未確認。変換できない部品は配らず、起動記録に残す（Q-32 の仮定のまま）。

## Q-18　利用枠残量の取得元

| CLI | 取得元 | 取れる内容 | 根拠 |
|---|---|---|---|
| Claude Code | `--output-format stream-json` の `rate_limit_event` | 5時間枠と7日枠の使用率（0〜1）、リセット時刻、状態。起動中に流れてくる | 実測 |
| AGY | `agy usage --json` | モデル群ごとの週枠・5時間枠の残り（%）とリセット時刻。起動せずに問い合わせできる | 監督ユーザーで実行して確認 |
| Copilot | `--usage-output-file <ファイル>`（終了時の利用統計を JSON で書き出す）。`--max-ai-credits` で1回の上限も指定できる | その起動で使った量。契約全体の残量が入るかは未確認 | ヘルプ |
| Codex | `codex exec --json` には残量のイベントがない。`turn.completed` のトークン数だけ | その起動で使ったトークン数 | 実測、文書（要約） |

- Codex は「不明」と表示する（REQ-024 の定めどおり）。枯渇はエラー出力で検知する（表8-1）。
- AGY の `agy usage` は受注者ユーザーで実行する必要がある（契約は受注者ユーザーのログインに結び付く）。
- 副産物：Claude Code の結果行に認証の期限（`credential_expires_at`）が入っている（実測）。Q-33（認証期限の予告）の取得元に使える。

## Q-28　GUIアプリから常駐ハブへの中継の要否と方式

解消した（2026-12-04）。以下は調査の経過と結果である。

- **Claude Code を動かすアプリ（Claude デスクトップアプリのコードタブ、CLI、IDE拡張）は、中継なしでつながる見込み。** Claude Code は HTTP のMCPサーバーへ直接つながり、ヘッダーで識別子を渡せる（Q-27 で実測）。`claude mcp add --transport http … --header …` で登録できる（ヘルプ）。統括担当を Claude Code のセッションで動かすなら、中継は要らない。
- **Codex のアプリと CLI は設定（`~/.codex/config.toml`）を共有する**（ヘルプ：`mcp_servers` の一覧にアプリ用の項目が出る）。CLI で通った HTTP 接続がアプリでも通る見込みだが、アプリでは未確認。
- **Claude Desktop のチャット画面からの接続は未確認。** 公式文書は、遠隔のサーバーを「コネクタ」の画面から追加する手順と、設定ファイルにコマンド起動型（stdio）のサーバーを書く手順を示している（文書）。localhost の HTTP へ直接つなげるか、コネクタが監督のMacから接続するのかは、文書に書かれていなかった。
- **AGY（Antigravity IDE）は、設定ファイルに HTTP のサーバーとヘッダーを書ける**（文書）。IDE では未確認。

**監督の回答（2026-12-04）：統括担当を呼ぶアプリは、Claude Desktop と Antigravity（IDE）が主になる。** この2つを対象に実機確認する。手順は `docs/poc/q28-procedure.md`。stdio の中継の試作（`docs/poc/q27/q28-relay.mjs`）は、作成者が試験用のプログラムから動作を確かめた（ツール一覧、echo、slow_echo がハブまで届く。無効な識別子では接続できない）。

**実機確認の結果（2026-12-04、記録は `docs/poc/q28-procedure.md`）：2つのアプリとも、中継なしで HTTP のハブへ直接つながった。** Claude Desktop はコードタブ（Claude Code のセッション）で確かめた。チャット画面は監督が使わないため確かめていない。

設計案：統括担当と常駐セッションの接続は HTTP の直接接続とし、stdio の中継は本番の構成に入れない。直接つなげないアプリを使う必要が出た時点で、試作済みの中継（`docs/poc/q27/q28-relay.mjs`）を基に追加する。要件定義書の Q-28 の仮定（stdio の中継を用意する）からの変更である。**監督が確認し、Q-28 は解消とした（2026-12-04）。**

待ち時間の上限（既定）は、Antigravity IDE が180秒、Claude Desktop のコードタブが無応答300秒だった。`wait_for_event` は、180秒より十分短い時間で応答を返して呼び直させる方式を設計案とする。

## Q-27 の残り（AGY の識別子の渡し方）への手がかり

AGY は、作業フォルダごとの設定ファイル `<作業フォルダ>/.agents/mcp_config.json` にMCPサーバーとヘッダーを書ける（文書）。担当ごとに作業クローンが分かれている（BR-023）ので、ハブが起動前に各作業クローンへこのファイルを書き出せば、同時に動く AGY の担当へ別々の識別子を渡せる見込みがある。受注者ユーザー全体の設定（`agy mcp add`）に登録する方式より安全である。ヘッドレス起動でこのファイルが読まれるかは未確認で、次の実機確認の対象とする。識別子をファイルに書くため、コミットへの混入を防ぐ扱いは共通部品と同じにする。

## 第3回の実機確認の結果（2026-12-04）

上の調査で「未確認」とした点を、受注者ユーザーの実機で確かめた。詳細は `docs/poc/q29-procedure.md` の記録欄。

| 未決事項 | 結果 | 設計案 |
|---|---|---|
| Q-29 | Claude Code は `--setting-sources project`、`--strict-mcp-config`、`--plugin-dir` の組合せで、同期されたプラグイン・スキル・コネクタが外れ、ハブと配ったスキルは残った。`--safe-mode` はハブまで外れて使えない。Codex・Copilot・AGY は、受注者ユーザーに同期由来のものが今は入っておらず、消せるかは確かめられていない（Codex のプラグインの現状は取得できず不明） | Claude Code は上の組合せで起動する。4CLIとも、起動時に読み込んだプラグイン・スキル・MCPサーバーを記録し、想定外のものがあれば起動記録と判子の画面に表示する（BR-051 の定めどおり） |
| Q-32 | スキルは、Claude Code が `--plugin-dir`、Codex・Copilot・AGY が作業フォルダの `.agents/skills/` で読めた（Codex は認識まで） | ハブが起動前に、保持している版の共通部品を、Claude Code 用のフォルダと作業クローンの `.agents/skills/` へ書き出す。書き出したファイルは Git の除外に入れる。エージェント定義の変換は未調査のまま |
| Q-18 | Claude Code は使用率を取れる。AGY は受注者ユーザーで残量を取れる。Copilot は起動ごとの使用量だけで、契約全体の残量は取れない。Codex は取れない | Claude Code と AGY は残量を表示する。Copilot と Codex は「不明」と表示し、Copilot は起動ごとの使用量を参考として記録する |
| Q-27 の残り | AGY は、作業フォルダごとの `.agents/mcp_config.json` で識別子を渡せた。同時起動でも混ざらない | AGY の担当には、ハブが起動前に作業クローンへこのファイルを書き出す。Git の除外に入れ、納品時の秘密情報の検査（BR-042）の対象にも含める |

残る確認：Codex のプラグインの現状（`codex plugin list` が応答しなかった原因）、Copilot の組込みMCPサーバーが `--disable-builtin-mcps` で外れたことの機械的な確認、エージェント定義（`.noraneko/agents`）の変換、4CLIの75秒を超える待ち時間。いずれも設計案の骨格は変えない見込みで、詳細設計又は試行で確かめる候補とする。
