# Issue 1 設計書　部品どうしの取決めと、リポジトリの土台

版0.1　2026-12-09　作成：設計担当（Claude Opus 5.5）　状態：監督の承認前

## 0. この設計書について

### 0.1 位置づけ

- 対象は GitHub の Issue 1 である。範囲の正は [first-build-scope-0.1.md](first-build-scope-0.1.md)（以下「範囲書」）による。
- 節・表・処理・データの番号（3.4、表D6-2、PR-、DT-、DD- など）は、[基本設計書](noraneko-basic-design-0.1.md)（版0.1。以下「基本設計書」）のものである。状態と遷移の番号は、[要件定義書](../requirements/noraneko-requirements-1.0.md)の表4-3・表4-4・表4-5 のものである。
- 今回は PoC である。 **この設計書で決める取決めは、監督の承認の後も【設計案】として扱う。** 「確定」とは書かない。基本設計書の【設計案】【未決】を、ここで確定したものとして扱わない。
- 目的は、Issue 2（ハブ本体）、Issue 3（起動係・CLI・取込み・検査）、Issue 4（判子の画面）の担当が、この設計書だけを読んで、互いの入出力を決められることである。

### 0.2 監督が決めたこと（ヒアリングの結果）

| 番号 | 決めたこと | この設計書の節 |
|---|---|---|
| H1 | 起動係の操作は8つ（範囲書の6つ＋ファイルの書出し、指示ファイルの照合）。入力は標準入力の JSON 1件、引数は操作名だけ | 6 |
| H2 | 統括担当の認証は、ハブ起動時に発行する接続識別子1つ（0600 のファイル）。DT-19 は作らない。担当は起動識別子（Bearer） | 5.1 |
| H3 | 判子の画面と API は 127.0.0.1 だけで待ち受ける。合言葉は初回起動時に乱数で作る。Cookie と Origin・Host で守る。PIN・ペアリングは作らない | 7、8 |
| H4 | 取決めは zod のスキーマを正とし、TS の型は `z.infer` で導く | 2.2 |
| H5 | DT-04 と DT-11 は全項目。ほかの表は最初の範囲で使う項目だけ | 3 |
| H6 | 検査は `tsc --noEmit`、Biome、`node --test`。まとめて `npm run check` | 10 |
| DD-28 | 作業番号は `NRK-`＋通番6桁以上＋Damm 法のチェックデジット1桁。採番の上限のファイルは作らない | 3.3 |
| Q-31 | 承認スコープは型に4区切りを入れ、最初の範囲では「マージ可能宣言まで」に固定する | 4.1 |

### 0.3 基本設計書・範囲書と食い違う点（まとめ）

| 番号 | 食い違う点 | 根拠 |
|---|---|---|
| X-1 | 判子の画面は 127.0.0.1 だけで待ち受ける。基本設計書 6.3 は「LAN向けのアドレスの1ポート」 | 範囲書 2「画面の守り」、3（スマホからの操作を後回し）。H3 |
| X-2 | 端末の資格情報と PIN の代わりに、合言葉と Cookie で監督を確かめる（PR-101、102、C01 の読替え） | 範囲書 3、4。H3 |
| X-3 | 統括担当は DT-19（監督側の接続）を作らず、起動時に発行する接続識別子1つで識別する（3.5.1 の読替え） | H2 |
| X-4 | 起動係の操作は、範囲書の6つに「ファイルの書出し」「指示ファイルの照合」を足した8つ | H1。範囲書 3（`AGENTS.md` 1枚の照合）と、CLIへのMCP接続設定の書出しに要る |
| X-5 | DT-11 の「端末」の項目には、端末の代わりに、画面のセッション又は担当の起動記録を表す値を入れる | X-2 による |
| X-6 | 採番の上限のファイルを作らない（DD-28 の後半） | 範囲書 3。監督の決定 |
| X-7 | DT-02（保持している設定）を作らない。プロジェクトの設定は、ハブの設定ファイルから起動時に1回読む | 範囲書 3（設定の再読込み・取外しは後回し、起動時に1回読む）。Issue の表の指定（DT-01、03〜13、20、22）に DT-02 は含まれない |
| X-8 | 納品コミットを、ハブではなく起動係（受注者のユーザー）が作業クローンの中に作る（6.4 の `make-delivery-commit`）。要件定義書の表4-5（作業ブランチへのコミット：ハブは ×）と食い違い、表4-5 の改訂待ちである | 基本設計書 DD-28（監督 2026-12-09、DQ-10 で【確定】）、10.7（要件定義書の改訂が要るもの）。要件定義書は書き換えない |

## 1. 用語と、識別に使う値

| 用語 | この設計書での意味 |
|---|---|
| 取決め | 部品の間で受け渡す値の形。`src/contracts/` に zod のスキーマとして書く |
| 担当 | 受注者のユーザーで起動される CLI の担当（設計・製造・検収）。起動識別子で識別する |
| 統括担当 | 監督のユーザーで動く担当。接続識別子で識別する |
| 起動識別子 | 担当の起動1回ごとにハブが発行する推測できない値（PR-104） |
| 接続識別子 | ハブが起動のときに、ファイルがなければ1つ作る、統括担当用の値（H2、D-1） |
| 合言葉 | 判子の画面と API に入るための値（H3） |
| 作業の根 | 受注者のユーザーの側で、作業クローンと起動ごとのフォルダを置く決まったフォルダ。起動係の設定に書く |
| 監督の領域 | 監督のユーザーのアプリ用の領域（macOS では、監督のホームの下のアプリケーションサポートのフォルダ）の下の `noraneko/` フォルダ。以下「監督の領域」と書く |

識別子・秘密の値の作り方（共通）：`crypto.randomBytes(32)` を base64url（パディングなし、43文字）で表したものとする。台帳とメモリーには、SHA-256 の16進（小文字64文字）だけを置く（DD-27）。

## 2. フォルダの構成とファイルの持ち主

### 2.1 構成

```
package.json
package-lock.json
tsconfig.json
biome.json
.gitignore
.nvmrc
src/
  contracts/            ← Issue 1 が作る。取決め（zod のスキーマと、それから導いた型）
    index.ts            ← 下のすべてを再輸出する
    common.ts           ← 共通の値（識別子、ハッシュ、時刻、冪等キー、作業番号の形）
    domain.ts           ← 状態、ルート、承認スコープ、役割、フェーズ、投稿の種類
    transitions.ts      ← 遷移の表の型と、例の2行（31本の中身は Issue 2）
    rejection.ts        ← 拒否の区分（表D7-1 の14）
    envelope.ts         ← 応答の3部分の形（MCP と画面の API で共通）
    mcp-tools.ts        ← MCP 11本の入力・応答、呼べる役割
    launcher.ts         ← 起動係8操作の入出力
    ui-api.ts           ← 判子の API の入出力
    ledger-schema.ts    ← 台帳の CREATE 文（文字列の定数）と、表の行の型
    chain.ts            ← 承認記録の連鎖のハッシュの対象の型と、正規化の決まり（定数）
    ports.ts            ← 部品の間の接ぎ口（インターフェース）。代役を作るための型
  hub/                  ← Issue 2 が作る（台帳、状態機械、MCP の窓口、起動識別子）
    index.ts            ← Issue 1 は空の骨組みだけ置く
  launcher/             ← Issue 3 が作る（起動係の本体。受注者のユーザーで動く）
    index.ts            ← 同上
  hubgit/               ← Issue 3 が作る（ハブ側の Git：取込み、作業ブランチ、完了判定、検査の呼出し）
    index.ts            ← 同上
  ui/                   ← Issue 4 が作る（判子の画面の HTTP と、静的なページ）
    index.ts            ← 同上
test/
  contracts/            ← Issue 1 が作る（取決めのテスト）
  hub/                  ← Issue 2
  launcher/             ← Issue 3
  hubgit/               ← Issue 3
  ui/                   ← Issue 4
```

### 2.2 決まり

- `src/contracts/` は Issue 1 の持ち物である。Issue 2〜4 は読むだけとし、変える必要があれば、製造を止めて統括担当へ報告する（設計の変更として扱う）。Issue 2〜4 が並行で触れても衝突しないようにするためである。
- 取決めは zod のスキーマを正とする。TS の型は `export type X = z.infer<typeof X>` で導く。型だけを別に手で書かない（H4）。
- 外から入る値（MCP の入力、起動係の標準入力、画面の API の本文）は、必ず該当するスキーマで `parse` してから使う。オブジェクトのスキーマは `.strict()` とし、定義していない項目は「入力の不正」で拒否する（表D7-1）。
- 部品の間の呼出しは、`src/contracts/ports.ts` の接ぎ口の型だけを通す。たとえば Issue 2 は `src/launcher/` を直接 import しない。各 Issue は、相手の接ぎ口の代役（テスト用の実装）を自分の `test/` の下に作る。
- import は拡張子 `.ts` 付きの相対パスで書く（Node の型の取り除きで直接実行するため。10.2）。
- 依存の向き：`contracts` は何にも依存しない（zod だけ）。`hub`、`launcher`、`hubgit`、`ui` は `contracts` に依存する。`launcher` は `hub` と `ui` に依存しない（起動係は MCP にも台帳にも触れない。6.5）。

### 2.3 実行の単位

| 実行するもの | 入口 | 動くユーザー |
|---|---|---|
| ハブ（MCP の窓口、判子の画面、台帳、hubgit） | `src/hub/main.ts`（Issue 2 が作る。画面は Issue 4 の `src/ui/` の関数をハブが呼んで待ち受ける） | 監督 |
| 起動係 | `src/launcher/main.ts`（Issue 3 が作る） | 受注者（`sudo -n -u noraneko-worker` で呼ばれる） |

判子の画面は、ハブと同じプロセスで、MCP とは別のポートで待ち受ける。画面は台帳を直接読まず、`ports.ts` の `StampService`（7.5）を通す。

## 3. 台帳の表の定義

### 3.1 共通の決まり

- SQLite（`node:sqlite` の `DatabaseSync`）のファイル1つ（DD-22）。置き場所は監督の領域の `ledger.sqlite`。開くときに `PRAGMA journal_mode=WAL`、`PRAGMA foreign_keys=ON`、`PRAGMA busy_timeout=5000` を設定する。
- 表はすべて `STRICT` とする（型の取り違えを SQLite に拒ませる）。
- 内部の番号は `INTEGER PRIMARY KEY`。時刻は協定世界時の ISO 8601 文字列（ミリ秒まで、末尾 `Z`。例 `2026-12-09T03:04:05.678Z`）を `TEXT` で置く（DD-25）。記録の前後は番号で決める。
- コミットは40文字の完全なハッシュ（小文字16進）で置く（DD-26）。
- 真偽は `INTEGER`（0 又は 1）。列の値の範囲は `CHECK` で縛る。値の一覧は `domain.ts` の列挙と同じ文字列とする。
- JSON を入れる列は `TEXT` とし、列名の末尾を `_json` にする。中身の形は `ledger-schema.ts` に zod のスキーマとして置く。
- 記録は消さない（DD-23）。書き換えてよいのは、下の表で「今の値」と書いた列と、失効・終了・無効の時刻と理由の列だけである。
- 版の管理：`PRAGMA user_version = 1` を置く。最初の範囲では作り直しで済ませ、移行の仕組みは作らない（範囲書 3）。
- 下の表の「最初の範囲で使う項目だけ」の表は、基本設計書の主な項目のうち、使わない項目を省いている。省いた項目は各表の下に書く。後から列を足すのは、移行が要る変更として扱う。

### 3.2 表の定義

列の書き方：`列名 型 制約　-- 意味`。

#### DT-01　projects（プロジェクト。最初の範囲で使う項目だけ）

```sql
CREATE TABLE projects (
  id                 INTEGER PRIMARY KEY,
  name               TEXT NOT NULL UNIQUE,           -- 名前。識別には使わない（DD-24）
  repo_path          TEXT NOT NULL,                  -- 本線リポジトリの場所（今の値）
  default_base_branch TEXT NOT NULL,                 -- 既定の基底ブランチ（今の値）
  operation_mode     TEXT NOT NULL CHECK (operation_mode IN ('trial')),  -- 運用の形。最初は試行だけ
  supervisor_git_name  TEXT NOT NULL,                -- 監督の Git の名前（完了判定の主体の証拠に使う）
  supervisor_git_email TEXT NOT NULL,
  created_at         TEXT NOT NULL
) STRICT;
```

省いた項目：GitHub のリポジトリとアカウント、取外しの時刻。登録の仕方は 8.3（ハブの設定ファイルから起動時に入れる）。

#### DT-03　tickets（チケット。最初の範囲で使う項目だけ）

```sql
CREATE TABLE tickets (
  id                 INTEGER PRIMARY KEY,
  project_id         INTEGER NOT NULL REFERENCES projects(id),
  work_seq           INTEGER NOT NULL UNIQUE,        -- 作業番号の通番（台帳全体で1本）
  work_no            TEXT NOT NULL UNIQUE,           -- 作業番号（例 NRK-0001234）
  requirement        TEXT NOT NULL,                  -- 要件
  acceptance_json    TEXT NOT NULL,                  -- 受け入れ条件（文字列の配列）
  base_branch        TEXT NOT NULL,
  work_branch        TEXT NOT NULL,                  -- 例 noraneko/NRK-0001234
  created_by         TEXT NOT NULL,                  -- 起票した者。最初は 'orchestrator' だけ
  state              TEXT NOT NULL,                  -- 今の値。12状態（CHECK は 4.1 の列挙）
  paused_from_state  TEXT,                           -- 今の値。停止前の状態
  pause_reasons_json TEXT NOT NULL DEFAULT '[]',     -- 今の値。停止の理由の配列
  scope_wait_json    TEXT,                           -- 今の値。範囲拡張待ちの戻り先 {before, next}
  route              TEXT NOT NULL,                  -- 今の値。最初は 'normal' だけが入る
  approval_scope     TEXT,                           -- 今の値。設計承認で入る。それまで NULL
  return_count       INTEGER NOT NULL DEFAULT 0,     -- 今の値。差し戻し回数
  approved_design_commit TEXT,                       -- 今の値。有効な設計承認の設計書コミット
  accepted_commit    TEXT,                           -- 今の値。有効な検収合格の対象コミット
  merge_check        TEXT CHECK (merge_check IN ('unchecked','unconfirmed')), -- 今の値。取込みの確認結果
  last_transition_seq INTEGER NOT NULL,              -- 今の値。最後の遷移の記録（DT-04 の seq）
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
) STRICT;
CREATE INDEX tickets_project_state ON tickets(project_id, state);
```

`state`、`paused_from_state`、`route`、`approval_scope` の CHECK は、4.1 の列挙の文字列をそのまま並べる（`ledger-schema.ts` で列挙から組み立てる）。
省いた項目：親チケット、深さ（子チケットは後回し。0 として扱う）、保留（秘密情報の検査は後回し）。

#### DT-04　transitions（遷移の記録。全項目）

```sql
CREATE TABLE transitions (
  seq                INTEGER PRIMARY KEY,            -- 台帳全体の通し番号
  ticket_id          INTEGER NOT NULL REFERENCES tickets(id),
  ticket_seq         INTEGER NOT NULL,               -- チケットの中の通し番号（1から）
  transition_no      INTEGER NOT NULL CHECK (transition_no BETWEEN 1 AND 31), -- 表4-4 の No.
  operation          TEXT NOT NULL,                  -- きっかけの操作（4.2 の TriggerOp）
  from_state         TEXT,                           -- No.1 は NULL
  to_state           TEXT NOT NULL,
  from_route         TEXT,
  to_route           TEXT NOT NULL,
  from_scope         TEXT,
  to_scope           TEXT,
  from_return_count  INTEGER,
  to_return_count    INTEGER NOT NULL,
  from_paused_json   TEXT,                           -- 変化の前の停止前の状態と理由
  to_paused_json     TEXT,
  actor_kind         TEXT NOT NULL CHECK (actor_kind IN ('supervisor','orchestrator','assignee','hub')),
  actor_ref          TEXT NOT NULL,                  -- 'ui-session:<照合値の先頭16文字>'、'orchestrator'、'launch:<DT-07 id>'、'hub'
  evidence_kind      TEXT CHECK (evidence_kind IN ('approval_record','delivery','verdict','approval_request','check_run','merge_evidence')),
  evidence_ref       TEXT,                           -- 根拠の記録の番号（文字列。表をまたぐため）
  at                 TEXT NOT NULL,
  UNIQUE (ticket_id, ticket_seq)
) STRICT;
```

- 状態・ルート・承認スコープ・回数・停止前の状態のどれか1つでも変われば、1行を足す（DD-19）。基本設計書の「変化の前と後」を、項目ごとの前後の列に分けた。
- 範囲拡張待ちの戻り先の変化は、`to_state = 'awaiting_scope_extension'` の行と DT-03 の `scope_wait_json` で表す。
- 書込み：DT-03 の今の値の更新と同じトランザクションで足す（DD-16）。DT-03 の `last_transition_seq` は、この行の `seq` と一致させる（5.5 の照合）。

#### DT-05　rosters・roster_slots（編成表と編成枠。最初の範囲で使う項目だけ）

```sql
CREATE TABLE rosters (
  id                 INTEGER PRIMARY KEY,
  ticket_id          INTEGER NOT NULL REFERENCES tickets(id),
  version            INTEGER NOT NULL,               -- チケットの中の連番（1から）
  proposed_by        TEXT NOT NULL,                  -- 'orchestrator'
  independence_ok    INTEGER NOT NULL,               -- 提案時の独立性の判定
  independence_detail_json TEXT NOT NULL,            -- 違反の決まりの番号など
  approved_record_seq INTEGER REFERENCES approval_records(seq), -- 承認した判子（設計の枠は表内なら NULL のまま有効）
  created_at         TEXT NOT NULL,
  UNIQUE (ticket_id, version)
) STRICT;

CREATE TABLE roster_slots (
  id                 INTEGER PRIMARY KEY,
  roster_id          INTEGER NOT NULL REFERENCES rosters(id),
  phase              TEXT NOT NULL CHECK (phase IN ('design','build','accept')),
  is_lead            INTEGER NOT NULL CHECK (is_lead = 1), -- 最初は主任1人ずつ
  vendor             TEXT NOT NULL CHECK (vendor IN ('anthropic','openai','google','github')), -- CLI の提供元
  cli                TEXT NOT NULL CHECK (cli IN ('claude','codex','agy','copilot')),
  model              TEXT NOT NULL,                  -- モデル表の名前
  model_vendor       TEXT NOT NULL CHECK (model_vendor IN ('anthropic','openai','google')), -- 背後のモデルのベンダー（独立性の比較に使う）
  in_table           INTEGER NOT NULL,               -- モデル表の内か
  same_vendor_exception INTEGER NOT NULL DEFAULT 0 CHECK (same_vendor_exception = 0), -- 検収の例外の申請。最初の範囲では常に0
  UNIQUE (roster_id, phase)
) STRICT;
```

省いた項目：製造方式（直轄）、APIキーを使うか、監督側の接続。モデル表はハブの設定ファイルに置く（8.3）。
`vendor` は CLI の提供元で、`cli` と固定で対応する（claude＝anthropic、codex＝openai、agy＝google、copilot＝github）。`model_vendor` は、モデル表（8.3）の `model_vendor` から写す。Copilot は背後のモデルによって anthropic・openai・google のどれにもなるため、独立性はこの `model_vendor` で比べる（下の「独立性の判定」。監督の判断 D-8）。

#### 独立性の判定（PR-C06 の、最初の範囲での決まり）

| 項目 | 決まり |
|---|---|
| 比較の対象 | そのチケットの設計・製造に関与した全担当。最初の範囲では、最新の編成表の設計の枠と製造の枠に就いた担当（DT-06。外れた担当も含む）と、それより前の版の編成表の設計・製造の枠のモデル。統括担当は比較の対象に入れない（監督側のセッションの扱いは後回し） |
| 比べる値 | `model_vendor` と `model`（モデル表の名前） |
| 違反 | 検収の枠の `model_vendor` が、比較の対象のどれかの `model_vendor` と同じ（BR-014、032、058）。同じベンダー・別モデルの例外（AC-009c）は、最初の範囲では認めない |
| 例外の申請 | `same_vendor_exception` は最初の範囲では受け付けない。propose_roster の入力にあれば（値によらず）`invalid_input` で拒否する。列は常に0 |
| 判定の時点 | ①提案時（propose_roster）：判定して `independence` で返す。違反でも編成表の版は作るが、その版は判子に載せられない（設計承認の判子が `independence` で拒否される）。②判子時（設計承認）：`shown_target.roster_version` の版で判定し直す。③検収の合格の受付時（submit_verdict）：検収の担当について判定し直す（担当の交代は後回しだが、比較の対象が変わる場合に備える） |
| 結果の形 | `{ ok: boolean, violations: { rule: 'BR-014' \| 'BR-032' \| 'BR-058', slot_phase: Phase, conflicting_phase: Phase, model_vendor: string }[] }` |

#### DT-06　assignees（担当。最初の範囲で使う項目だけ）

```sql
CREATE TABLE assignees (
  id                 INTEGER PRIMARY KEY,
  slot_id            INTEGER NOT NULL REFERENCES roster_slots(id),
  vendor             TEXT NOT NULL,
  model              TEXT NOT NULL,
  display_name       TEXT,                           -- register で申告（表示用）
  tags_json          TEXT NOT NULL DEFAULT '[]',     -- 得意タグ（表示用）
  available          INTEGER NOT NULL DEFAULT 1,     -- 稼働可否（表示用）
  git_author_name    TEXT NOT NULL,                  -- コミットの作成者
  git_author_email   TEXT NOT NULL,
  assigned_at        TEXT NOT NULL,
  released_at        TEXT,
  release_reason     TEXT,
  claimed_at         TEXT,                           -- 引受けの記録（受注）
  claimed_launch_id  INTEGER REFERENCES launches(id)
) STRICT;
CREATE UNIQUE INDEX assignees_one_active ON assignees(slot_id) WHERE released_at IS NULL;
CREATE UNIQUE INDEX assignees_one_claim  ON assignees(slot_id) WHERE claimed_at IS NOT NULL;
```

`assignees_one_claim` は、交代を後回しにしている最初の範囲でだけ成り立つ（枠ごとの引受けは1件、BR-059）。

#### DT-07　launches（起動記録。最初の範囲で使う項目だけ）

```sql
CREATE TABLE launches (
  id                 INTEGER PRIMARY KEY,
  assignee_id        INTEGER NOT NULL REFERENCES assignees(id),
  ticket_id          INTEGER NOT NULL REFERENCES tickets(id),
  slot_id            INTEGER NOT NULL REFERENCES roster_slots(id),
  generation         INTEGER NOT NULL,               -- 担当ごとの世代（1から）
  token_hash         TEXT NOT NULL UNIQUE,           -- 起動識別子の SHA-256
  os_user            TEXT NOT NULL,
  cli                TEXT NOT NULL,
  args_json          TEXT NOT NULL,                  -- 引数（識別子・キーを含めない）
  home               TEXT NOT NULL,
  path_env           TEXT NOT NULL,
  clone_id           INTEGER NOT NULL REFERENCES clones(id),
  start_commit       TEXT,
  pgid               INTEGER,                        -- 起動係が返したプロセスグループの番号
  pg_started_at      TEXT,                           -- その開始時刻（起動係が返した値のまま）
  deadline_at        TEXT NOT NULL,                  -- 時間の上限（範囲書 3）
  started_at         TEXT NOT NULL,
  ended_at           TEXT,
  end_reason         TEXT CHECK (end_reason IN ('exited','waiting','timeout','killed','launch_failed')),
  exit_code          INTEGER,
  revoked_at         TEXT,
  revoke_reason      TEXT CHECK (revoke_reason IN ('delivered','verdict','exited','hub_restart','killed')),
  UNIQUE (assignee_id, generation)
) STRICT;
CREATE INDEX launches_open ON launches(ended_at) WHERE ended_at IS NULL;
```

省いた項目：CLIの版、コミットの作成者（DT-06 から引く）、保持している設定の版、APIキー、読み込まれたプラグイン等、配らなかった共通部品、認証の期限。

#### DT-08　clones（作業クローン。最初の範囲で使う項目だけ）

```sql
CREATE TABLE clones (
  id                 INTEGER PRIMARY KEY,
  slot_id            INTEGER NOT NULL UNIQUE REFERENCES roster_slots(id), -- 枠に1つ（REQ-011）
  path               TEXT NOT NULL UNIQUE,           -- 作業の根の下の場所
  owner_user         TEXT NOT NULL,
  base_commit        TEXT NOT NULL,
  created_at         TEXT NOT NULL,
  discarded_at       TEXT
) STRICT;
```

#### DT-09　posts（投稿。最初の範囲で使う項目だけ）

```sql
CREATE TABLE posts (
  id                 INTEGER PRIMARY KEY,            -- 台帳全体の番号（get_board の「どこから先」に使う）
  ticket_id          INTEGER NOT NULL REFERENCES tickets(id),
  thread_seq         INTEGER NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN ('order','question','answer','delivery','verdict','command','instruction','notice')),
  author_kind        TEXT NOT NULL CHECK (author_kind IN ('supervisor','orchestrator','assignee','hub')),
  author_ref         TEXT NOT NULL,                  -- DT-04 の actor_ref と同じ書き方
  to_json            TEXT NOT NULL DEFAULT '[]',     -- 宛先（'orchestrator'、'design'、'build'、'accept'、'supervisor'）
  summary            TEXT NOT NULL,                  -- 500字以内（Unicode の文字数。BR-033）
  refs_json          TEXT NOT NULL DEFAULT '[]',     -- 参照（{path?, commit?} の配列）
  at                 TEXT NOT NULL,
  UNIQUE (ticket_id, thread_seq)
) STRICT;
```

投稿の種類は BR-048 の8つを型に入れる。最初の範囲で書き込むのは、統括担当・担当・ハブの種類（発注、質問、回答、納品、判定、通知）と、判子の記録（指令）だけである。指示（監督の自由記述）は画面に入れない（範囲書 2 の画面の項目にないため）。

#### DT-10　approval_requests・open_questions（承認依頼と要確認事項）

```sql
CREATE TABLE approval_requests (
  id                 INTEGER PRIMARY KEY,
  ticket_id          INTEGER NOT NULL REFERENCES tickets(id),
  design_commit      TEXT NOT NULL,                  -- ①設計書の対象コミット（設計の納品の取込みコミット）
  design_doc_path    TEXT NOT NULL,                  -- ①設計書のコミットの中の場所
  key_points         TEXT NOT NULL,                  -- ②設計の要点
  deferred_points    TEXT NOT NULL,                  -- ④判断を先送りにした点
  created_by         TEXT NOT NULL,                  -- 'orchestrator'
  created_at         TEXT NOT NULL
) STRICT;

CREATE TABLE open_questions (                        -- ③判断を要する点（要確認事項）
  id                 INTEGER PRIMARY KEY,
  request_id         INTEGER NOT NULL REFERENCES approval_requests(id),
  question_no        TEXT NOT NULL,                  -- プロジェクトの番号（例 Q-1）
  question           TEXT NOT NULL,
  options_json       TEXT NOT NULL,                  -- 選択肢の配列（{id, label}）
  recommended_option TEXT,                           -- 推奨案の id
  recommendation_reason TEXT,
  free_text_allowed  INTEGER NOT NULL,
  answer_option      TEXT,                           -- 監督の回答（選択）
  answer_text        TEXT,                           -- 監督の回答（自由記述）
  answered_record_seq INTEGER REFERENCES approval_records(seq), -- 回答した判子
  UNIQUE (request_id, question_no)
) STRICT;
```

省いた項目：設計レビューの結果（独立レビューの記録は後回し。範囲書 3）、添付。

#### DT-11　approval_records（承認記録。全項目）

```sql
CREATE TABLE approval_records (
  seq                INTEGER PRIMARY KEY,            -- 通し番号（1から。欠けなし。max+1 をトランザクションの中で振る）
  ticket_id          INTEGER REFERENCES tickets(id), -- チケットに属さない記録は NULL
  project_id         INTEGER REFERENCES projects(id),-- チケットに属さずプロジェクトに属す記録。両方 NULL は全体
  kind               TEXT NOT NULL,                  -- 種類（4.1 の ApprovalKind）
  input_json         TEXT NOT NULL,                  -- 入力の内容（正規化した JSON。9.2）
  shown_target_json  TEXT NOT NULL,                  -- 表示時の対象版（正規化した JSON）
  config_version     TEXT,                           -- 保持している設定の版。DT-02 を作らないので最初は NULL
  device             TEXT NOT NULL,                  -- 端末。最初は 'ui-session:<照合値の先頭16文字>' 又は 'launch:<DT-07 id>'（X-5）
  at                 TEXT NOT NULL,
  prev_hash          TEXT NOT NULL,                  -- 直前の記録のハッシュ。seq=1 は '0' を64個
  hash               TEXT NOT NULL UNIQUE,           -- この記録のハッシュ（9.2）
  invalidated_at     TEXT,                           -- 後から書き足す。ハッシュの対象外
  invalidated_reason TEXT
) STRICT;
CREATE INDEX approval_records_ticket ON approval_records(ticket_id, kind);
```

- 最初の範囲で足す種類は、`design_approval`（設計承認）、`design_return`（設計承認待ちからの差し戻し）、`acceptance_pass`（検収の合格の判定）の3つである。型には基本設計書の種類を一通り入れる（4.1）。
- 無効にするとき（No.12 の設計承認の無効、PR-210 の合格の無効）は、`invalidated_at` と `invalidated_reason` だけを書き足す。

#### DT-12　deliveries（納品・判定。最初の範囲で使う項目だけ）

```sql
CREATE TABLE deliveries (
  id                 INTEGER PRIMARY KEY,
  ticket_id          INTEGER NOT NULL REFERENCES tickets(id),
  assignee_id        INTEGER NOT NULL REFERENCES assignees(id),
  launch_id          INTEGER NOT NULL REFERENCES launches(id),
  kind               TEXT NOT NULL CHECK (kind IN ('deliverable','verdict')),
  phase              TEXT NOT NULL CHECK (phase IN ('design','build','accept')),
  declared_commit    TEXT,                           -- 担当が申告したコミット（納品）
  delivery_commit    TEXT,                           -- 取り込んだコミット（納品コミットのハッシュ。判定の合格では対象コミット）
  report_json        TEXT,                           -- 納品報告の5項目
  verdict            TEXT CHECK (verdict IN ('pass','fail')),
  findings_json      TEXT,                           -- 指摘（不合格）
  proposed_return    TEXT CHECK (proposed_return IN ('building','designing')),
  decided_return     TEXT CHECK (decided_return IN ('building','designing')), -- 統括担当の決定（今の値。1回だけ書く）
  decided_at         TEXT,
  approval_record_seq INTEGER REFERENCES approval_records(seq), -- 合格の判定の連鎖の記録
  at                 TEXT NOT NULL
) STRICT;
CREATE INDEX deliveries_ticket ON deliveries(ticket_id, kind);
```

省いた項目：分担完了、続行不能、子の取込みの種類、サブエージェントの使用以外の拡張。

#### DT-13　check_runs・check_items（検査結果。最初の範囲で使う項目だけ）

```sql
CREATE TABLE check_runs (
  id                 INTEGER PRIMARY KEY,
  ticket_id          INTEGER NOT NULL REFERENCES tickets(id),
  target_commit      TEXT NOT NULL,
  os_user            TEXT NOT NULL,
  all_required_ok    INTEGER,                        -- 終わるまで NULL
  started_at         TEXT NOT NULL,
  ended_at           TEXT
) STRICT;

CREATE TABLE check_items (
  run_id             INTEGER NOT NULL REFERENCES check_runs(id),
  idx                INTEGER NOT NULL,
  name               TEXT NOT NULL,
  required           INTEGER NOT NULL,
  ok                 INTEGER NOT NULL,
  exit_code          INTEGER,                        -- 時間切れ等で取れないときは NULL
  duration_ms        INTEGER NOT NULL,
  log_path           TEXT NOT NULL,                  -- 監督の領域の中の相対パス（6.4 の下。起動係が返した出力をハブが書く）
  output_truncated   INTEGER NOT NULL,               -- 1 MiB で切ったか
  PRIMARY KEY (run_id, idx)
) STRICT;
```

省いた項目：保持している設定の版、秘密情報の検査の結果。

#### DT-20　idempotency（冪等キーの記録）

```sql
CREATE TABLE idempotency (
  caller_kind        TEXT NOT NULL CHECK (caller_kind IN ('orchestrator','launch','ui')),
  caller_ref         TEXT NOT NULL,                  -- 'orchestrator'、DT-07 の id、'supervisor'
  idem_key           TEXT NOT NULL,
  operation          TEXT NOT NULL,                  -- ツール名又は API 名
  content_digest     TEXT NOT NULL,                  -- 内容の要約値（9.3）
  status             TEXT NOT NULL CHECK (status IN ('in_progress','accepted','rejected','unchanged','retryable')),
  response_json      TEXT,                           -- 確定した応答（3部分の形）
  created_at         TEXT NOT NULL,
  finished_at        TEXT,
  PRIMARY KEY (caller_kind, caller_ref, idem_key)
) STRICT;
```

- 呼出し元を起動記録（DT-07 の id）で表すので、失効した起動識別子でも、その起動の結果を照会できる（BR-057）。
- 統括担当は `caller_ref = 'orchestrator'` に固定する。接続識別子は作り直されることがあるが（5.1、D-1）、冪等キーの記録は引き継がれる。
- 画面の判子は `caller_kind = 'ui'`、`caller_ref = 'supervisor'` に固定する（監督は1人。セッションが変わっても送り直しの結果を受け取れるようにする）。
- 「拒否」で確定したものも記録し、同じキー・同じ内容の送り直しには同じ拒否を返す。
- `status` に `retryable` を足す（CHECK の一覧は `in_progress`、`accepted`、`rejected`、`unchanged`、`retryable`）。「受付停止」「一時的な失敗」で終わった試行は、次のように扱う（表D7-1 の「同じ冪等キーで送り直してよい」）。
  1. 初めてのキーで「受付停止」「一時的な失敗」になった場合：行を `status = 'retryable'`、`response_json` にその拒否、`finished_at` を入れて作る。
  2. `in_progress` の行（Git の取込みの途中など）が一時的な失敗で終わった場合：行を消さず、`status` を `retryable` に、`response_json` と `finished_at` を書き換える。
  3. 試行ごとに、DT-22 に1行（`result = 'rejected'`、`reject_category` が `transient` 又は `not_accepting`）を足す。試行の履歴は DT-22 に残り、DT-20 の行は最後の試行の結果だけを持つ（DD-23 の「書き換えるのは今の値だけ」の範囲）。
- 送り直しの受付の規則（同じ呼出し元・同じキー）：行がない → 初めてとして処理する。`content_digest` が違う → `idempotency_conflict`。同じで `in_progress` → `in_progress` を返す（二重に実行しない）。同じで `accepted`・`rejected`・`unchanged` → 保存した `response_json` をそのまま返す。同じで `retryable` → 同じトランザクションの中で行を `in_progress` に書き換え、処理をやり直す（`created_at` は変えない）。

#### DT-22　operation_log（操作の記録）

```sql
CREATE TABLE operation_log (
  id                 INTEGER PRIMARY KEY,
  at                 TEXT NOT NULL,
  caller_kind        TEXT NOT NULL CHECK (caller_kind IN ('orchestrator','launch','ui','hub','unknown')),
  caller_ref         TEXT NOT NULL,
  operation          TEXT NOT NULL,
  target             TEXT,                           -- 作業番号など
  result             TEXT NOT NULL CHECK (result IN ('accepted','rejected','unchanged','in_progress')),
  reject_category    TEXT,                           -- 5.4 の区分の値
  detail             TEXT                            -- 反した条件の名前など。秘密の値を入れない
) STRICT;
CREATE INDEX operation_log_at ON operation_log(at);
```

認証なしの要求（識別子がない・合わない）は `caller_kind = 'unknown'` で残す。識別子の値そのものは残さない。

### 3.3 作業番号（DD-28）

- 形：`NRK-` ＋ 通番（10進、ゼロ埋めで6桁以上）＋ チェックデジット1桁。正規表現 `^NRK-(\d{6,})(\d)$`。
- チェックデジット：ゼロ埋めした通番の数字列に対する Damm 法（位数10の弱全対称準群の標準の表）の値。例：通番 123 → `000123` → チェックデジット 4 → `NRK-0001234`（基本設計書の例と一致する）。
- 通番：DT-03 の `work_seq` の最大値＋1 を、起票のトランザクションの中で振る。1から始める。使い回さない。採番の上限のファイルは作らない（X-6）。台帳を作り直した場合は1からになる（試験用の台帳のため、範囲書 3 で受け入れている）。
- `contracts/common.ts` には、形のスキーマ（正規表現）と Damm の表（定数）だけを置く。チェックデジットの計算と検証の関数は Issue 2 が作る。Issue 1 のテストでは、表の値と例の1件（`NRK-0001234` が形に合うこと）だけを確かめる。

## 4. 状態と遷移の表のデータの形

### 4.1 列挙（`contracts/domain.ts`）

| 型 | 値（コードの文字列 ＝ 要件定義書の名前） |
|---|---|
| `TicketState`（12） | `opened`＝起票、`designing`＝設計中、`awaiting_design_approval`＝設計承認待ち、`building`＝製造中、`post_build_review`＝製造後監修、`accepting`＝検収中、`awaiting_merge`＝マージ待ち、`awaiting_scope_extension`＝範囲拡張待ち、`escalated`＝エスカレーション、`paused`＝一時停止、`done`＝完了、`cancelled`＝取消し |
| `TerminalState` | `done`、`cancelled` |
| `Route`（3） | `normal`＝通常、`minor`＝軽微改修、`skip_acceptance`＝検収省略 |
| `ApprovalScope`（4） | `until_build`＝製造まで、`until_review`＝監修まで、`until_acceptance`＝検収まで、`until_merge_declaration`＝マージ可能宣言まで |
| `FirstScopeApprovalScope` | `z.literal('until_merge_declaration')`（Q-31。最初の範囲の固定） |
| `Role` | `orchestrator`＝統括担当、`design`＝設計担当、`build`＝製造担当、`accept`＝検収担当 |
| `Phase` | `design`、`build`、`accept` |
| `Actor`（遷移の実行者） | `supervisor`、`orchestrator`、`design_lead`、`build_lead`、`accept_lead`、`slot_assignee`（その相の編成枠の担当）、`parent_assignee`、`permitted_subcontractor`、`hub` |
| `PostKind`（8、BR-048） | `order`＝発注、`question`＝質問、`answer`＝回答、`delivery`＝納品、`verdict`＝判定、`command`＝指令、`instruction`＝指示、`notice`＝通知 |
| `PauseReason` | `quota`、`cli_failure`、`auth_expired`、`hub_restart`、`reconcile_wait`、`blocked_report`、`supervisor` |
| `ApprovalKind` | `design_approval`、`design_return`、`acceptance_pass`、`post_review_done`、`scope_extension`、`manual_done`、`cancel`、`escalation_decision`、`return_command`、`additional_change`、`shortcut_route`、`final_diff`、`roster_approval`、`pause_command`、`resume_command`。最初の範囲で使うのは前の3つ |
| `Vendor` | `anthropic`、`openai`、`google`、`github` |
| `CliKind` | `claude`、`codex`、`agy`、`copilot` |

画面に出す日本語の名前は、`domain.ts` に `stateLabel: Record<TicketState, string>` のように対応表で置く。

### 4.2 遷移の表の型（`contracts/transitions.ts`）

```ts
export const TriggerOp = z.enum([
  'post_contract',          // 起票
  'claim_contract',         // 受注
  'submit_deliverable',     // 納品
  'submit_approval_request',// 承認依頼
  'stamp_design_approval',  // 設計承認の判子（承認・差し戻し）
  'stamp_post_review_done', 'stamp_scope_extension', 'stamp_manual_done',
  'stamp_cancel', 'stamp_escalation_decision', 'stamp_return', 'stamp_additional_change',
  'stamp_pause', 'stamp_resume',
  'submit_verdict', 'decide_return', 'declare_mergeable',
  'report_blocked', 'report_child_merged', 'resume',
  'hub_merge_check',        // 完了判定（PR-212）
  'hub_detect',             // 範囲外変更・監督以外のマージ・不整合の検知
  'hub_target_change',      // 対象版の変更検知（PR-217）
  'hub_return_limit',       // 差し戻し上限到達
  'hub_scope_end',          // 承認スコープの終端到達（PR-C07）
  'hub_pause',              // 障害時の停止
]);

const StateSet = z.array(TicketState).min(1);
export const TransitionTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('states'), states: StateSet }).strict(),          // 決まった遷移先（候補が複数なら判定で選ぶ）
  z.object({ kind: z.literal('paused_from') }).strict(),                       // 停止前の状態（No.22）
  z.object({ kind: z.literal('recorded_next') }).strict(),                     // 記録した次の状態（No.26）
  z.object({ kind: z.literal('designated_non_terminal') }).strict(),           // 監督が指定（No.19）
]);

// 遷移を起こす操作の1段。role = 'record' は記録だけ（状態を変えない）、'commit' は遷移を確定する操作。
// 1行の steps には 'commit' がちょうど1つあり、'record' はその前に0個以上並ぶ（並びの順に行われる）。
export const TransitionStep = z.object({
  op: TriggerOp,
  actor: Actor,
  role: z.enum(['record', 'commit']),
}).strict();

export const TransitionRow = z.object({
  no: z.number().int().min(1).max(31),       // 表4-4 の No.
  from: z.union([z.literal('none'), StateSet]), // No.1 だけ 'none'
  to: TransitionTarget,
  steps: z.array(TransitionStep).min(1),      // きっかけの操作と実行者の組の並び（下の TransitionStep）
  routes: z.array(Route).min(1),              // その遷移が許されるルート
  countsReturn: z.enum(['none', 'increment', 'reset']), // 差し戻し回数への作用（BR-010）
  checksScope: z.boolean(),                    // 承認スコープの判定をするか（3.4.3）
  basicDesignProcess: z.array(z.string()),     // 表D3-5 の処理ID（例 ['PR-207']）
  inFirstScope: z.boolean(),                   // 最初の範囲で動かして確かめるか
  note: z.string(),                            // 前提条件の要約（日本語）
}).strict()
  .refine(r => r.steps.filter(s => s.role === 'commit').length === 1
            && r.steps[r.steps.length - 1]?.role === 'commit',
          'steps は record が0個以上の後に commit が1つ');
export type TransitionRow = z.infer<typeof TransitionRow>;

export const TransitionTable = z.array(TransitionRow).length(31)
  .refine(rows => rows.every((r, i) => r.no === i + 1), 'No. は 1〜31 の昇順で欠けなし');
```

- 「非終端の状態」（No.18、20、24）は、`from` に非終端の11状態（No.20 は一時停止を除く10状態）を明示して並べる。省略記法は作らない。
- 31本の中身は Issue 2 が `src/hub/` の下に `TransitionTable` に合う定数として書き、テストで `TransitionTable.parse` を通す。
- 最初の範囲で `inFirstScope: true` にするのは、No.1、2、4、5、6、8、11、12、13、14、29 とする（通常ルートと差し戻し。範囲書 1、2）。ほかは表のデータとして入れるが、動かして確かめない。

例（`transitions.ts` にコメントではなく、`exampleRows` という定数として2行を置き、テストで `TransitionRow.parse` を通す）：

```ts
export const exampleRows = [
  {
    no: 5, from: ['awaiting_design_approval'],
    to: { kind: 'states', states: ['building'] },
    steps: [{ op: 'stamp_design_approval', actor: 'supervisor', role: 'commit' }], routes: ['normal'],
    countsReturn: 'none', checksScope: false, basicDesignProcess: ['PR-207'], inFirstScope: true,
    note: '全要確認事項に回答、編成表と承認スコープを含み、表示時の対象版と一致（BR-005、006、054、056）',
  },
  {
    no: 11, from: ['accepting'],
    to: { kind: 'states', states: ['building'] },
    steps: [
      { op: 'submit_verdict', actor: 'accept_lead', role: 'record' },   // 不合格の判定を記録（状態は検収中のまま）
      { op: 'decide_return', actor: 'orchestrator', role: 'commit' },  // 戻り先の決定で製造中へ移る
    ],
    routes: ['normal', 'minor'],
    countsReturn: 'increment', checksScope: false, basicDesignProcess: ['PR-209', 'PR-210'], inFirstScope: true,
    note: '不合格の判定（記録）と戻り先の決定（確定）。回数は判定の記録の時点で加算し、加算した回数が上限N未満（BR-010、011）',
  },
] satisfies TransitionRow[];
```

- `countsReturn` の作用は、`record` の段がある行ではその段（No.11、12 では submit_verdict の受付）で起こす。上限に達した場合は、同じ受付で No.17 の行（`steps: [{ op: 'hub_return_limit', actor: 'hub', role: 'commit' }]`）へ進む（BR-011。戻り先の決定より優先）。
- 窓口は、ある操作の受付で、その操作が `commit` の段にある行だけを遷移の候補にする。`record` の段にしか現れない操作は、遷移の記録（DT-04）を作らない。

### 4.3 役割と操作の権限（表4-5 のうち最初の範囲）

権限の表は、MCP のツールごとに 5.3 の「呼べる役割」として持つ（`mcp-tools.ts` の `toolRoles`）。遷移の表の `steps[].actor` は、遷移ごとの実行者である。窓口はまず `toolRoles` で絞り（PR-C03。一覧にも出さない）、次に遷移の表で状態と実行者を確かめる（PR-C05）。

## 5. MCP 11本の入出力

### 5.1 接続と認証（6.2.1 のうち最初の範囲）

| 項目 | 内容 |
|---|---|
| 待受け | `127.0.0.1` の1ポート。Streamable HTTP。公式 TypeScript SDK（`@modelcontextprotocol/sdk`） |
| パス | `/mcp` |
| 担当の認証 | `Authorization: Bearer <起動識別子>`。SHA-256 を DT-07 の `token_hash` と照合し、束縛（チケット、役割、担当、編成枠、世代）を得る |
| 統括担当の認証 | `Authorization: Bearer <接続識別子>`。ハブは起動のときに、監督の領域の `orchestrator-token` を読む。ファイルがなければ接続識別子を1つ作り、0600 で書く。あれば使い続ける（所有者と権限が合わなければ、起動を止める）。メモリーには SHA-256 だけを持つ。漏れたときは、監督がファイルを消してハブを起動し直す（D-1）。監督は、その値を統括担当のアプリの MCP の設定に手で入れる（H2）。台帳には置かない |
| 照合 | 識別子の SHA-256 どうしを `crypto.timingSafeEqual` で比べる |
| 拒否 | 識別子がない・合わない要求は、HTTP 401 で返し、ツールの一覧も返さない。`Origin` ヘッダー付きの要求と、`Host` が `127.0.0.1:<port>`・`localhost:<port>` 以外の要求は HTTP 403 |
| セッション | MCP のセッションを、最初に認証した識別子に結び付ける。別の識別子での使用は 403 |
| 見せるツール | `toolRoles` でその役割に許されたツールだけを一覧に出す。一覧にないツールの呼出しは「権限なし」 |
| 失効 | 失効した起動識別子は、状態を変えるツールについて、同じ冪等キーの結果の照会だけを通す（DT-20 に記録がある場合は前の結果を返す。ない場合は「失効」で拒否） |

### 5.2 共通の形（`contracts/envelope.ts`、`contracts/common.ts`）

冪等キー：

```ts
export const IdempotencyKey = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/);
```

状態を変えるツール（register と get_board 以外の9本）は、入力に `idempotency_key` を必ず含める。

応答（MCP のツールの結果では `structuredContent` にこの形を入れ、`content` には同じものを `JSON.stringify` した文字列を1件入れる。`outcome` が `rejected` のときは `isError: true` とする）：

```ts
export const Outcome = z.enum(['accepted', 'rejected', 'unchanged', 'in_progress']);
//  accepted＝成立、rejected＝拒否、unchanged＝変化なし（閲覧・同じ内容の登録）、in_progress＝受付済み・処理中（6.2.2 の60秒）

export const ExternalItem = z.object({
  author_kind: z.enum(['supervisor', 'orchestrator', 'assignee', 'hub']), // ハブが台帳から付ける
  source: z.string(),          // 出所（例 'post:123'、'delivery:45'、'ticket:NRK-0001234:requirement'）
  untrusted_text: z.string(),  // 外部データの本文。名前で「ハブの指示ではない」ことを示す（PR-C11）
}).strict();

// ShownTarget は common.ts に置く（envelope.ts と ui-api.ts の両方が使うため。形は 7.3）。
// 対象版が合わないときに返す「今の値」。判子は ShownTarget（7.3）をそのまま入れ、画面は読み直した値で送り直せる。
export const CurrentTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('shown_target'), value: ShownTarget }).strict(),          // 判子（設計承認）
  z.object({ kind: z.literal('commit'), field: z.enum(['work_branch_head', 'accepted_commit', 'latest_design_delivery']),
             value: Commit.nullable() }).strict(),                                    // 宣言・判定・承認依頼
]);

export const Rejection = z.object({
  category: RejectCategory,    // 5.4
  condition: z.string(),       // 反した条件の名前（例 'BR-032'、'missing:report.verification'）
  message: z.string(),         // 日本語の説明
  current_state: TicketState.optional(),   // 「状態が合わない」のとき
  current_target: CurrentTarget.optional(), // 「対象版が合わない」のとき。今の値（下）
  revoke_reason: z.string().optional(),    // 「失効」のとき
}).strict();

export const makeEnvelope = <H extends z.ZodTypeAny>(hub: H) => z.object({
  outcome: Outcome,
  hub: hub.optional(),                    // ②ハブが作った項目（成立時。ツールごとの形）
  rejection: Rejection.optional(),        // ②拒否のときだけ
  external: z.array(ExternalItem).default([]), // ③外部データ
}).strict();
```

- `outcome = 'rejected'` のときは `rejection` が必ずあり、`hub` はない。`accepted`・`unchanged` のときは `hub` が必ずあり、`rejection` はない。`in_progress` はどちらもない。この関係は `superRefine` で縛る。
- 担当のツールは、チケットを入力で指定しない（束縛のチケットが対象。AC-018b）。統括担当のツールは `work_no` で指定する。
- 要約（summary）の長さは Unicode の符号位置の数で数える（`[...s].length`）。zod の `max` は UTF-16 の長さなので、`refine` で数える。

### 5.3 ツールの一覧と、呼べる役割

| ツール | 呼べる役割（`toolRoles`） | 冪等キー | 処理 | 主な遷移 |
|---|---|---|---|---|
| register | design、build、accept | 不要 | PR-105 | なし |
| post_contract | orchestrator | 要 | PR-201 | No.1 |
| propose_roster | orchestrator | 要 | PR-202 | なし |
| claim_contract | design、build、accept | 要 | PR-203 | No.2、29 |
| submit_deliverable | design、build（主任） | 要 | PR-204 | No.8（製造）。設計は状態を変えない（No.4 は承認依頼で起こる） |
| submit_verdict | accept（主任） | 要 | PR-209 | 合格は状態を変えない。不合格は決定待ち。上限到達は No.17 |
| decide_return | orchestrator | 要 | PR-210 | No.11、12 |
| post_message | orchestrator、design、build、accept | 要 | PR-301 | なし |
| get_board | orchestrator、design、build、accept | 不要 | PR-302 | なし |
| submit_approval_request | orchestrator | 要 | PR-206 | No.4 |
| declare_mergeable | orchestrator | 要 | PR-211 | No.13（範囲は固定なので No.25 にはならない） |

`toolRoles: Record<ToolName, Role[]>` を `mcp-tools.ts` に置く。

### 5.4 拒否の区分（`contracts/rejection.ts`。表D7-1 の14）

| 値 | 名前 | 最初の範囲で返す場面の例 |
|---|---|---|
| `unauthenticated` | 認証なし | 識別子がない・合わない（HTTP 401 で返し、ツールの結果にはならない）。画面：Cookie なし |
| `revoked` | 失効 | 納品の受理の後に、別のキーで submit_deliverable |
| `pin_mismatch` | PIN不一致 | 最初の範囲では返さない。画面の合言葉の誤りは `unauthenticated` とする |
| `idempotency_conflict` | 冪等キーの衝突 | 同じキーで内容が違う |
| `forbidden` | 権限なし | 製造の担当が submit_verdict |
| `state_mismatch` | 状態が合わない | 起票のまま submit_deliverable |
| `target_mismatch` | 対象版が合わない | 判子の表示時の対象版が今と違う。宣言の対象コミットが合格と違う |
| `precondition` | 前提条件の不足 | 報告の項目の不足、承認依頼の前の納品がない |
| `independence` | 独立性・編成の違反 | 検収の担当が製造と同じベンダー |
| `limit` | 上限 | 最初の範囲では返さない（同時起動の上限を置く場合だけ） |
| `invalid_input` | 入力の不正 | スキーマに合わない |
| `secret_detected` | 秘密情報の検出 | 最初の範囲では返さない（検査は後回し） |
| `not_accepting` | 受付停止 | ハブの終了処理中 |
| `transient` | 一時的な失敗 | fetch の失敗、台帳の一時的な書込みの失敗 |

`RejectCategory = z.enum([...14個])`。`retryableWithSameKey = ['not_accepting', 'transient']` を定数で置く。

### 5.5 ツールごとの入出力

記法：入力・応答の `hub` は zod の `.strict()` のオブジェクトとする。`?` は省略可。型の名前は `mcp-tools.ts` での名前。`Commit = z.string().regex(/^[0-9a-f]{40}$/)`、`WorkNo` は 3.3 の形。`Summary` は500字以内の文字列。

#### register（PR-105）

- 入力 `RegisterInput`：`display_name: string(1〜40)`、`tags?: string(1〜20)[] (最大10)`、`available?: boolean`（省略時 true）。
- 応答 `hub`：`role: Role`、`work_no: WorkNo`、`slot_id: number`、`phase: Phase`、`is_lead: boolean`、`vendor: Vendor`、`model: string`、`work_branch: string`、`clone_path: string`。
- `outcome`：初回は `accepted`、同じ値の再登録は `unchanged`。
- 拒否：`invalid_input`。申告の値で権限は変わらない（AC-018c）。

#### post_contract（PR-201）

- 入力 `PostContractInput`：`idempotency_key`、`project: string`（DT-01 の名前）、`requirement: string(1〜20000)`、`acceptance: string(1〜2000)[] (1〜50件)`、`base_branch?: string`（省略時は既定の基底ブランチ）、`route?: z.literal('normal')`。
- 応答 `hub`：`work_no: WorkNo`、`state: 'opened'`、`work_branch: string`、`base_branch: string`、`base_commit: Commit`。
- 拒否：`precondition`（存在しないプロジェクト・基底ブランチ）、`invalid_input`（`route` に normal 以外）。
- 下請けの申請の番号（子チケット）と指名は、最初の範囲では入力に置かない（子チケット後回し。指名は propose_roster で行う）。

#### propose_roster（PR-202）

- 入力 `ProposeRosterInput`：`idempotency_key`、`work_no`、`slots: RosterSlotInput[]`（`phase` ごとに1件、計3件）。`RosterSlotInput = { phase: Phase, cli: CliKind, model: string }`（`.strict()`。`same_vendor_exception` を含めると `invalid_input`。`model_vendor` はモデル表から引き、入力に取らない）。
- 応答 `hub`：`roster_version: number`、`independence`（3.2 の DT-05 の下の「結果の形」）、`stamp_required: boolean`（表外のモデルがあれば true。最初の範囲の画面にその判子はないので、true のときは設計承認の判子で編成表の版も一緒に承認する。7.3）、`design_slot_effective: boolean`（設計の枠が表内のモデルで、この時点で有効になったか。BR-020）。
- 拒否：`state_mismatch`（起票以外で設計の枠を変える等）、`invalid_input`（相の重複・欠け、モデル表にない cli、`same_vendor_exception` がある）。独立性の違反は拒否せず、`independence.ok = false` で返し、「判子に載せられない」とする（表D6-2）。
- 成立すると、設計の枠が有効なら、ハブは設計の担当の起動を予約する（表D3-6。起票と編成表の両方がそろった時点）。

#### claim_contract（PR-203）

- 入力 `ClaimContractInput`：`idempotency_key` だけ。
- 応答 `hub`：`clone_path: string`、`work_branch: string`、`base_branch: string`、`state: TicketState`、`transition_no: 2 | 29 | null`。
- 拒否：`state_mismatch`、`precondition`（作業クローンがない、承認されていない枠）、`independence`（同じ枠を別の担当が引受け済み。BR-059）。同じ担当が呼び直した場合は `unchanged`。

#### submit_deliverable（PR-204）

- 入力 `SubmitDeliverableInput`：`idempotency_key`、`target_commit: Commit`（作業ブランチの先頭）、`report: DeliveryReport`、`design?: { doc_path: string, questions_path?: string }`（設計の納品だけ必須）。
- `DeliveryReport`（納品報告の5項目）：`summary: Summary`、`refs: { path?: string, commit?: Commit }[]`、`verification_done: string[]`、`not_verified: string[]`、`subagents_used: boolean`。
- 応答 `hub`：`delivery_commit: Commit`（ハブが起動係に作らせて取り込んだ納品コミット）、`result: 'advanced' | 'unchanged_state'`、`state: TicketState`、`transition_no: 8 | null`、`token_revoked: true`。
- 拒否：`forbidden`（主任でない）、`precondition`（報告の項目の不足、設計書の場所が対象コミットにない）、`target_mismatch`（作業ブランチの先頭が申告と違う、未コミットの変更がある）、`transient`（取込みの失敗）。
- 60秒を超えそうなら `in_progress` を返す（6.2.2）。

#### submit_verdict（PR-209）

- 入力 `SubmitVerdictInput`：`idempotency_key` と、`verdict` で分ける判別共用体。
  - 合格：`{ verdict: 'pass', target_commit: Commit, summary: Summary }`
  - 不合格：`{ verdict: 'fail', findings: { title: string(1〜200), detail: Summary }[] (1〜50件), proposed_return: 'building' | 'designing' }`
- 応答 `hub`：`delivery_id: number`、`return_count: number`、`escalated: boolean`、`awaiting_return_decision: boolean`、`approval_record_seq?: number`（合格のとき）、`token_revoked: true`。
- 拒否：`forbidden`、`independence`（BR-032）、`target_mismatch`（ハブが取り込んだ作業ブランチの先頭と違う。BR-062）、`state_mismatch`。

#### decide_return（PR-210）

- 入力 `DecideReturnInput`：`idempotency_key`、`work_no`、`return_to: 'building' | 'designing'`。
- 応答 `hub`：`state: TicketState`、`transition_no: 11 | 12`、`invalidated: ('design_approval' | 'acceptance_pass')[]`。
- 拒否：`precondition`（決定を待つ不合格の判定がない）、`invalid_input`（ルートに合わない戻り先）、`state_mismatch`。

#### post_message（PR-301）

- 入力 `PostMessageInput`：`idempotency_key`、`work_no?`（統括担当は必須、担当は指定しない。`superRefine` ではなくハブが役割で確かめる）、`kind: PostKind`、`to?: ('orchestrator' | 'design' | 'build' | 'accept' | 'supervisor')[]`、`summary: Summary`、`refs?`。
- 役割ごとに使える種類（表4-5）：統括担当＝order、question、answer。設計・製造＝question、answer、delivery。検収＝question、answer、verdict。これを `postKindsByRole` として置く。
- 応答 `hub`：`post_id: number`、`thread_seq: number`。投稿は状態を変えない（AC-057）。
- 拒否：`forbidden`（許されない種類）、`invalid_input`（501字以上）。

#### get_board（PR-302）

- 入力は、呼出し元の役割で使うスキーマを分ける（窓口が束縛の役割を見て選ぶ）。
  - 統括担当 `GetBoardOrchestratorInput`：`scope` で分ける判別共用体。`{ scope: 'tickets', project?: string }`（案件一覧）、`{ scope: 'thread', work_no: WorkNo, after_post_id?, limit? }`。
  - 担当 `GetBoardAssigneeInput`：`scope` で分ける判別共用体。`{ scope: 'thread', after_post_id?, limit? }`（束縛されたチケットのスレッド）、`{ scope: 'my_queue', after_post_id?, limit? }`（束縛されたチケットの、自分の役割宛ての投稿）。`work_no` も `tickets` も持たない。
  - `after_post_id: number(0以上)`、`limit: number(1〜200、既定100)`。
  - 担当が `work_no` を付けた、又は `scope: 'tickets'` を指定した場合は、スキーマに合わないが、越権として `forbidden` で拒否する（窓口は、担当のスキーマで失敗したとき、統括担当のスキーマに合うなら `forbidden`、どちらにも合わなければ `invalid_input` とする）。
  - `mcpTools` の get_board の `shape` は、両方の項目を省略可で持つ平たい形とする（5.6）。
- 応答 `hub`：`tickets: TicketSummary[]`（`work_no`、`state`、`route`、`return_count`、`approval_scope`、`merge_check`）、`roster?: RosterView`、`checks?: CheckRunView[]`、`posts: { post_id, thread_seq, kind, to, at, external_index }[]`、`next_after_post_id: number | null`。
- `external`：投稿の本文（`summary`）と、チケットの要件・受け入れ条件。`posts[].external_index` が `external` の位置を指す。
- `outcome` は成立なら `unchanged`。拒否は `invalid_input` と `forbidden`。担当への応答の `tickets` は束縛されたチケットの1件だけ。

#### submit_approval_request（PR-206）

- 入力 `SubmitApprovalRequestInput`：`idempotency_key`、`work_no`、`design_commit: Commit`（設計の納品で取り込んだコミット）、`design_doc_path: string`、`key_points: string(1〜4000)`、`open_questions: OpenQuestionInput[]`（0件可）、`deferred_points: string(1〜4000)`。
- `OpenQuestionInput`：`question_no: string`、`question: string`、`options: { id: string, label: string }[]`、`recommended_option?: string`、`recommendation_reason?: string`、`free_text_allowed: boolean`。
- 応答 `hub`：`state: 'awaiting_design_approval'`、`transition_no: 4`、`request_id: number`。
- 拒否：`precondition`（設計の納品がない、4項目の不足）、`target_mismatch`（`design_commit` が最新の設計の納品と違う）、`state_mismatch`。設計レビューの結果は、最初の範囲では入力に置かない（範囲書 3）。

#### declare_mergeable（PR-211）

- 入力 `DeclareMergeableInput`：`idempotency_key`、`work_no`、`target_commit: Commit`。
- 応答 `hub`：`state: 'awaiting_merge'`、`transition_no: 13`。
- 拒否：`precondition`（有効な合格がない、検査の不合格・未実行）、`target_mismatch`（合格の対象・作業ブランチの先頭と違う）、`state_mismatch`。マージ前レビューの結果は入力に置かない。

### 5.6 MCP SDK への渡し方

各ツールについて、zod のオブジェクトの形（項目の名前からスキーマへの対応、いわゆる raw shape）と、それを `.strict()` で包んだスキーマの2つを置く。

```ts
export const PostContractShape = { idempotency_key: IdempotencyKey, project: z.string().min(1), ... };
export const PostContractInput = z.object(PostContractShape).strict();
export type PostContractInput = z.infer<typeof PostContractInput>;
```

- 判別共用体の submit_verdict と get_board は raw shape で書けないため、`*Shape` は項目を省略可で並べた平たい形とし、`*Input` を判別共用体で別に置く。
- `mcpTools` という表（`{ name, roles, shape, input, hubOutput }` の配列。11件）を置き、Issue 2 はこの表から登録する。

`.strict()` を保証する位置（決定）：

- 使う版：`@modelcontextprotocol/sdk` 1.32 系（2026-12-09 の `npm view` で 1.32.2。依存の zod は `^3.25 || ^4.0`）と、`zod` 4 系（同 4.6.7）。製造時に厳密な版に固定する。
- 高水準の `McpServer.registerTool` は、SDK が `inputSchema` で引数を検査・変換してからハンドラーへ渡すため、定義していない項目が取り除かれる場合があり、元の引数を確かめられない。そこで窓口（Issue 2）は **低水準の `Server` クラスを使い、`tools/list` と `tools/call` の要求の処理を自分で登録する**（`setRequestHandler(ListToolsRequestSchema, …)`、`setRequestHandler(CallToolRequestSchema, …)`）。
- 検証の位置：`tools/call` の処理の先頭で、①認証の束縛から役割を得て `toolRoles` で絞る（一覧にないツールは `forbidden`）、②`request.params.arguments`（SDK が手を加えていない元の引数）を `mcpTools[name].input.safeParse` に通す、③失敗すれば `invalid_input`（get_board は 5.5 の規則で `forbidden` も）を3部分の形で返す、④成功した値だけを処理へ渡す。この順は 3.4.2 の「呼出し元→冪等キー→権限」より前の入力の形の確かめとして置く（冪等キーは②を通った後に照合する）。
- `tools/list` の `inputSchema` は、`z.toJSONSchema(shape を z.object にしたもの)` で作る（`additionalProperties: false` を付ける）。
- A-16 は、この形（低水準の `Server` に11件を一覧として出せること）で確かめる。低水準の `Server` が使えない版の組合せだった場合は、製造担当は止めて報告する（監督の判断 D-11）。

## 6. 起動係8操作の入出力（`contracts/launcher.ts`）

### 6.1 呼び方

```
sudo -n -u noraneko-worker <起動係の実行ファイル> <操作名>     ← 標準入力に JSON 1件
```

- 引数は操作名だけ。識別子・キー・内容は標準入力で渡す（6.5、表D6-3 の下）。
- 起動係の実行ファイルの場所、作業の根、許された CLI の絶対パスと引数の形、PATH の並びは、起動係の設定ファイル（受注者だけが書け、ハブからは読むだけ）に書く。設置は監督が行う（AGENTS.md の禁止事項 6）。Issue 3 が手順を書く。
- 起動係は、標準入力を最後まで読み（上限 1 MiB）、`LauncherRequest[操作名].parse` を通してから処理する。

### 6.2 出力（CLIの起動以外）

標準出力に JSON 1件（末尾に改行1つ）。

```ts
export const LauncherOk = <R extends z.ZodTypeAny>(r: R) => z.object({ ok: z.literal(true), result: r }).strict();
export const LauncherErr = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.enum(['invalid_input', 'path_not_allowed', 'precondition', 'not_found', 'git_failed', 'internal']),
    message: z.string(),   // 日本語。秘密の値を入れない
  }).strict(),
}).strict();
```

終了コード：0＝`ok: true`、1＝`ok: false` で `invalid_input` 以外（確かめた結果の拒否）、2＝`invalid_input`、3＝`internal`（想定外）。標準エラーは人が読むための記録で、ハブは解析しない（ログに置くだけ）。ハブは、終了コードと JSON の `ok` が食い違う場合や JSON が読めない場合を `internal` として扱う。

### 6.3 CLIの起動の出力（流し方）

CLIの起動は、CLIが終わるまで起動係が親として残り、標準出力に **1行1件の JSON（NDJSON）** を流す。

```ts
export const LaunchFrame = z.discriminatedUnion('type', [
  z.object({ type: z.literal('started'), pgid: z.number().int().positive(), pg_started_at: z.string() }).strict(),
  z.object({ type: z.literal('stdout'), data_b64: z.string() }).strict(),  // CLIの標準出力のかたまり
  z.object({ type: z.literal('stderr'), data_b64: z.string() }).strict(),
  z.object({ type: z.literal('exit'), code: z.number().int().nullable(), signal: z.string().nullable() }).strict(),
  z.object({ type: z.literal('error'), error: LauncherErr.shape.error }).strict(),
]);
```

- 最初の行は `started` 又は `error`。`error` の後は何も流さない。
- `pg_started_at` は、起動係がプロセスグループの先頭のプロセスについて OS から得た開始時刻の文字列で、プロセスの終了の入力にそのまま返す（ハブは解釈しない）。
- 最後の行は `exit`（CLIの終了コード又はシグナル）。起動係自身の終了コードは、`exit` を流せたら 0、`error` なら 6.2 と同じ。
- CLIの標準入力は `/dev/null` とする。作業の指示は引数（許された形の中）で渡す。
- 時間の上限はハブが持ち、超えたらハブがプロセスの終了を呼ぶ（範囲書 3）。

### 6.4 操作ごとの入出力

項目の名前は snake_case。パスは絶対パスで渡し、起動係が作業の根の下かを、シンボリックリンクを解いた実際の場所で確かめる。

| 操作名 | 入力 | 確かめること | 結果 `result` |
|---|---|---|---|
| `create-clone` | `repo_path`、`base_commit: Commit`、`work_branch`、`clone_path`、`author: {name, email}` | `clone_path` が作業の根の下で、まだない。`git clone --no-local --no-hardlinks` 相当で作り（ハードリンクなし）、`safe.directory` は1回の呼出しの `-c` で指定し、全体の設定に書かない。`base_commit` から `work_branch` を作って取り出す。作成者をクローンの設定に書く | `head: Commit` |
| `write-file` | `target`：`{ kind: 'clone', clone_path, rel_path }` 又は `{ kind: 'launch_dir', launch_id: number, rel_path }`、`content: string`（UTF-8）、`mode?: 0o600 \| 0o644`（既定 0o600）、`git_exclude: boolean` | `rel_path` が相対で `..` を含まない。途中にシンボリックリンクがあれば従わない。`kind: 'clone'` の `rel_path` は、起動係の設定の許可一覧（CLIへのMCP接続設定の置き場所）にあるもの。`git_exclude` が true なら `.git/info/exclude` に1行足す（既にあれば足さない） | `path: string`（書いた実際の場所）、`sha256: string` |
| `launch-cli` | `cli: CliKind`、`args: string[]`、`clone_path`、`launch_id: number`、`env: { NORANEKO_MCP_URL: string, NORANEKO_MCP_TOKEN: string }`、`author: {name, email}` | `cli` が設定の一覧にあり、`args` が許された形に合う。`clone_path` が作業の根の下。環境は一から組み立てる（HOME は受注者のホーム、PATH は決まった並び、作成者は入力の値。`env` は決まった2つの名前だけ通す） | 6.3 の NDJSON |
| `clone-status` | `clone_path` | 作業の根の下 | `head: Commit`、`branch: string \| null`、`dirty_tracked: boolean`（追跡しているファイルの未コミットの変更） |
| `make-delivery-commit` | `clone_path`、`work_branch`、`declared_commit: Commit`、`message: string`（ハブが作る。作業番号と `Noraneko-Ticket:` の行を含む）、`author: {name, email}`、`base_delivery_commit: Commit \| null`（前回の納品コミット） | 作業の根の下。`work_branch` の先頭が `declared_commit`。追跡しているファイルに未コミットの変更がない。`base_delivery_commit` が `declared_commit` の祖先（null なら確かめない）。`commit-tree` で親1つ・同じツリーのコミットを作り、`update-ref` を先頭の比較付きで進める。フックと外部プログラムを働かせない（`-c core.hooksPath=/dev/null` 等。具体は Issue 3） | `delivery_commit: Commit`、`already_existed: boolean`（申告のコミットが既に未記録の納品コミットだった場合） |
| `run-checks` | `repo_path`、`target_commit: Commit`、`commands: { name: string, argv: string[], required: boolean, timeout_ms: number }[]`、`run_id: number` | 使い捨てのクローンを作業の根の下の検査用の場所に作る（ハードリンクなし）。各コマンドを新しいプロセスグループで、時間の上限付きで実行する | `items: { name, required, ok, exit_code: number \| null, timed_out: boolean, duration_ms, output_b64: string, output_truncated: boolean }[]`、`checkout_path: string` |
| `kill-process-group` | `pgid: number`、`pg_started_at: string` | 番号と開始時刻の両方が合い、受注者のユーザーのものである。合わなければ何もしない | `status: 'killed' \| 'already_gone' \| 'mismatch'`、`remaining: number`（終了を確かめた後に残ったプロセスの数。0 であるべき） |
| `verify-instructions` | `clone_path`、`files: { rel_path: string, sha256: string }[]`（最初の範囲は `AGENTS.md` 1件） | 作業の根の下 | `mismatches: { rel_path, reason: 'missing' \| 'differs', actual_sha256: string \| null }[]` |

- 検査ログの受け渡し（決定）：起動係が **出力の内容を結果の JSON で返す**。各コマンドの標準出力と標準エラーを1本にまとめ、先頭から 1 MiB までを base64 で `output_b64` に入れ、超えた分は捨てて `output_truncated: true` とする。ハブはそれを監督の領域の `logs/checks/<作業番号>/<DT-13 の run_id>-<idx>.log` に 0600 で書き、DT-13 の `log_path` に監督の領域の中の相対パスを入れる。受注者のファイルを監督が読む権限は要らない（監督が読める場所を別に作る案は採らない）。起動係の標準出力の上限は、コマンド数×1 MiB の base64 分になる。
- `verify-instructions` の照合の基準（`sha256`）は、ハブが本線リポジトリの基底ブランチの `AGENTS.md` から計算して渡す。違いがあったときの扱いは 6.6。

### 6.5 ハブ側の接ぎ口（`contracts/ports.ts`）

```ts
export interface LauncherPort {
  createClone(req: CreateCloneRequest): Promise<LauncherResult<CreateCloneResult>>;
  writeFile(req: WriteFileRequest): Promise<LauncherResult<WriteFileResult>>;
  launchCli(req: LaunchCliRequest, onFrame: (f: LaunchFrame) => void): Promise<LauncherResult<{ exit: ExitFrame }>>;
  cloneStatus(req: CloneStatusRequest): Promise<LauncherResult<CloneStatusResult>>;
  makeDeliveryCommit(req: MakeDeliveryCommitRequest): Promise<LauncherResult<MakeDeliveryCommitResult>>;
  runChecks(req: RunChecksRequest): Promise<LauncherResult<RunChecksResult>>;
  killProcessGroup(req: KillProcessGroupRequest): Promise<LauncherResult<KillProcessGroupResult>>;
  verifyInstructions(req: VerifyInstructionsRequest): Promise<LauncherResult<VerifyInstructionsResult>>;
}
export type LauncherResult<R> = { ok: true; result: R } | { ok: false; error: LauncherError };

export interface HubGitPort {               // ハブ（監督のユーザー）が本線リポジトリに対して行う Git
  // ① 納品コミットをハッシュ指定で専用の参照へ取り込む。本線のブランチは動かさない
  fetchDelivery(req: FetchDeliveryRequest): Promise<FetchDeliveryResult>;
  // ② 本線リポジトリの作業ブランチを、取り込んだコミットへ進める（比較付きの更新）
  advanceWorkBranch(req: AdvanceWorkBranchRequest): Promise<AdvanceWorkBranchResult>;
  isAncestor(req: { repo_path: string; ancestor: Commit; descendant: Commit }): Promise<boolean>;
  branchHead(req: { repo_path: string; branch: string }): Promise<Commit | null>;
  // ③ 完了判定（PR-212、試行時）の材料
  mergeEvidence(req: MergeEvidenceRequest): Promise<MergeEvidence>;
  readFileAt(req: { repo_path: string; commit: Commit; path: string }): Promise<string | null>;
}

type FetchDeliveryRequest = { repo_path: string; clone_path: string; commit: Commit; work_no: WorkNo; delivery_id: number };
type FetchDeliveryResult =
  | { ok: true; ref: string; fetched_commit: Commit }            // ref = refs/noraneko/delivery/<作業番号>/<delivery_id>
  | { ok: false; reason: 'fetch_failed' | 'commit_mismatch' | 'ref_exists'; message: string };

type AdvanceWorkBranchRequest = { repo_path: string; work_branch: string; new_commit: Commit; expected_old: Commit | null };
type AdvanceWorkBranchResult =
  | { ok: true; ref: string; old: Commit | null; new: Commit }   // ref = refs/heads/<作業ブランチ>
  | { ok: false; reason: 'old_mismatch' | 'not_descendant'; actual_old: Commit | null; message: string };

type MergeEvidenceRequest = { repo_path: string; base_branch: string; work_branch: string; accepted_commit: Commit;
                              supervisor: { name: string; email: string } };
type MergeEvidence = {
  base_head: Commit;                                   // 照合した時点の基底ブランチの先頭
  merged: boolean;                                     // 合格した対象コミットが基底ブランチの祖先か（①）
  how: 'merge_commit' | 'fast_forward' | 'squash_or_other' | 'not_merged';
  merge_commit: Commit | null;                         // マージコミットで取り込まれた場合、それ
  work_side_head: Commit | null;                       // 取り込まれた作業側の先頭（マージコミットの作業側の親、早送りなら更新直後の先頭）（④）
  committer: { name: string; email: string } | null;   // マージコミット（早送りなら work_side_head を先頭にした更新）を作った者
  by_supervisor: boolean | null;                       // committer が監督の Git の名前・メールアドレスと一致するか。判断できなければ null（③）
  commits_after_accept: Commit[];                      // 作業ブランチで合格の後に足されたコミット（②）
};
```

- `LauncherPort` の実装（`sudo` で起動係を呼ぶもの）と `HubGitPort` の実装は Issue 3 が `src/hubgit/` に作る。Issue 2 は代役を作って試す。
- 取込みの流れ（決定。`docs/poc/dq10/` で確かめた形）：起動係の `make-delivery-commit` → `fetchDelivery`（専用の参照へ。`fetched_commit` が要求の `commit` と違えば `commit_mismatch`）→ `advanceWorkBranch`（`expected_old` は台帳が持つ前回の取込みのコミット。初回は null で、ブランチがまだないことを確かめて作る。`new_commit` が `expected_old` の子孫でなければ `not_descendant`）。2つを分けたのは、取込み（やり直してよい。DD-18）と、本線の作業ブランチを動かすこと（台帳の記録と合わせる）を別々に確かめるためである。
- `advanceWorkBranch` は、作業ブランチ以外（基底ブランチ等）を動かさない。`refs/heads/` の下で `work_branch` が `noraneko/` で始まらない場合は拒否する。
- 完了判定（試行時）の主体の証拠：`how = 'merge_commit'` で `by_supervisor = true` のときだけ「監督が取り込んだ」とする。早送り・squash 等で主体が判断できないときは `by_supervisor = null` とし、ハブは「取込み未確認」とする（No.14 の「証拠がない場合」）。`by_supervisor = false` は No.18（監督以外のマージの検知）の材料になるが、最初の範囲では No.18 を動かさないため、エスカレーションにせず「取込み未確認」と表示する。基本設計書 3.5.3 の設計案のうち、試行時の最小の形として置く。

### 6.6 指示ファイルの照合で違いがあった場合

ハブは、担当を起動する直前に `verify-instructions` を呼ぶ。`mismatches` が1件以上あれば、最初の範囲では次のようにする（監督の確認 D-9）。

1. その起動をしない（`launch-cli` を呼ばない）。DT-07 の行は作らない。起動の予約は取り消す。
2. DT-22 に1行足す：`caller_kind = 'hub'`、`caller_ref = 'hub'`、`operation = 'launch'`、`target = <作業番号>`、`result = 'rejected'`、`reject_category = 'precondition'`、`detail = 'instructions_mismatch:<rel_path>:<reason>'`。このため DT-22 の `caller_kind` の CHECK に `'hub'` を足す。
3. 掲示板に、ハブの投稿（`kind = 'notice'`、`author_kind = 'hub'`、`to = ['supervisor', 'orchestrator']`）を1件足す。要約は「指示ファイルが基底ブランチと違うため、<相>の担当を起動しませんでした（<rel_path>）」。値やハッシュの全文は入れない。
4. チケットの状態は変えない（一時停止は後回しのため）。チケットはその状態のまま止まる。監督が原因（作業クローンの中の `AGENTS.md` の変更、又は基底ブランチの更新）を確かめて対処する。最初の範囲では、起動をやり直す入口を作らず、試験のチケットを作り直す（範囲書 3 の「作り直す」）。

### 6.7 Issue 3 への引継ぎ条件：受注者が本線に書けないこと

範囲書 4・5 の「受注者のユーザーから、本線リポジトリへの書込みと push が失敗する」は、Issue 3 が次の2つとして必ず扱う。

1. 監督向けの設置手順（Issue 3 が書き、監督が行う）の必須項目：
   - 本線リポジトリ（作業ツリーと `.git` の全体）の所有者を監督とし、受注者のユーザーに書込みの権限を与えない（グループ・その他に書込みなし、ACL で受注者に書込みを許さない）。
   - 受注者のユーザーが本線リポジトリを読めるようにする範囲（`create-clone` と `run-checks` で clone できるだけの読取り）。
   - 本線リポジトリに push の先（remote）として受注者から届く経路を作らない（受注者の作業クローンの `origin` は本線の場所を指すが、書込みは OS の権限で失敗する）。
   - sudoers の1行（`noraneko-worker` として起動係だけを、パスワードなしで実行できる）。
2. Issue 3 の受け入れ条件として実行するもの（受注者のユーザーで、起動係を通さずに直接試す）：
   - 本線リポジトリの作業ツリーにファイルを作る → 失敗する。
   - 本線リポジトリの `.git` の下（例：`refs/heads/` の下）にファイルを作る → 失敗する。
   - 受注者の作業クローンから、本線へ `git push` する → 失敗する（リモートの側で権限の誤りになる）。
   - 受注者の作業クローンで、本線の場所を指定して `git fetch` する → 成功する（読取りはできる）。

Issue 1 は、これらを製造しない。Issue 3 の設計書にこの節の項目がないときは、統括担当が差し戻す。

## 7. 判子の API（`contracts/ui-api.ts`）

### 7.1 待受けと守り（X-1、X-2）

| 項目 | 内容 |
|---|---|
| 待受け | `127.0.0.1` の1ポート（MCP とは別）。平文の HTTP。基本設計書 6.3 の「LAN向けのアドレス」とは違う（X-1） |
| Host | `127.0.0.1:<port>` 又は `localhost:<port>` だけを受ける。違えば 403 |
| Origin | 状態を変える要求（POST）は、`Origin` が `http://127.0.0.1:<port>` 又は `http://localhost:<port>` であることを必須にする。読取り（GET）は、`Origin` が付いていて違う場合だけ 403 |
| Cookie | 名前 `nrk_session`。属性 `HttpOnly; SameSite=Strict; Path=/`。`Secure` は付けない（平文のため）。値は識別子の作り方（1 の末尾）で作る。ハブはメモリーに SHA-256 と期限だけを持つ。期限は最後の使用から12時間。ハブの再起動で全部無効 |
| 照合 | Cookie の値の SHA-256 を、持っている値と `timingSafeEqual` で比べる（全件を比べ、早く抜けない） |
| Cookie なし | ページ（`GET /`）はログインの画面を返す。API は 401（`rejection.category = 'unauthenticated'`） |
| 本文 | `Content-Type: application/json` だけを受ける（それ以外は 415）。上限 64 KiB |

### 7.2 一覧

| メソッドとパス | 用途 | Cookie | 入力 | 応答 `hub` |
|---|---|---|---|---|
| `GET /` | 画面（1ページ）。Cookie がなければログインの画面 | 任意 | ― | HTML |
| `POST /api/login` | 合言葉のログイン | 不要 | `LoginInput` | `LoginOutput` |
| `POST /api/logout` | ログアウト | 要 | `{}` | `{}` |
| `GET /api/tickets` | チケットの一覧と状態 | 要 | クエリ `project?` | `TicketListOutput` |
| `GET /api/tickets/:work_no` | チケット1件の状態（編成表、遷移の記録、検査の結果） | 要 | ― | `TicketDetailOutput` |
| `GET /api/stamps/pending` | 判子待ちの一覧 | 要 | ― | `PendingStampsOutput` |
| `POST /api/stamps/design-approval` | 設計承認の判子（承認・差し戻し） | 要 | `DesignApprovalInput` | `DesignApprovalOutput` |
| `GET /api/tickets/:work_no/board` | 掲示板の表示 | 要 | クエリ `after_post_id?`、`limit?` | `BoardOutput`（本文は `external`） |

応答の本文は、MCP と同じ3部分の形（5.2 の `makeEnvelope`）とする。HTTP の状態コードは、`accepted`・`unchanged` が 200、`in_progress` が 202、`rejected` は区分で決める（`unauthenticated` 401、`forbidden` 403、`invalid_input` 400、`idempotency_conflict`・`state_mismatch`・`target_mismatch`・`precondition`・`independence` 409、`not_accepting` 503、`transient` 503）。

### 7.3 入出力

```ts
export const LoginInput = z.object({ passphrase: z.string().min(1).max(256) }).strict();
export const LoginOutput = z.object({}).strict();      // 成立時に Set-Cookie を付ける。合わなければ 401
```

- ログインの失敗が続く場合の制限は、失敗ごとに1秒待たせてから返すだけとする（受注者のユーザーからの総当たりに対して、合言葉が256ビットあるため十分とみる）。

```ts
export const TicketSummaryView = z.object({
  work_no: WorkNo, project: z.string(), state: TicketState, state_label: z.string(),
  route: Route, return_count: z.number().int(), approval_scope: ApprovalScope.nullable(),
  merge_check: z.enum(['unchecked', 'unconfirmed']).nullable(), updated_at: z.string(),
}).strict();
export const TicketListOutput = z.object({ tickets: z.array(TicketSummaryView) }).strict();

export const TicketDetailOutput = z.object({
  ticket: TicketSummaryView,
  base_branch: z.string(), work_branch: z.string(),
  roster: RosterView.nullable(),                       // 最新の版と枠、担当、引受けの有無
  transitions: z.array(TransitionView),                // DT-04 の行（no、from、to、operation、actor_kind、at）
  checks: z.array(CheckRunView),
  approved_design_commit: Commit.nullable(), accepted_commit: Commit.nullable(),
}).strict();
// 要件と受け入れ条件の本文は external に入れる
```

```ts
export const ShownTarget = z.object({
  design_commit: Commit,          // 承認依頼の設計書コミット
  roster_version: z.number().int().positive(),
  approval_request_id: z.number().int().positive(),
}).strict();

export const PendingStamp = z.object({
  stamp_kind: z.literal('design_approval'),            // 最初の範囲はこれだけ
  work_no: WorkNo,
  shown_target: ShownTarget,                           // 画面はこれを判子の入力にそのまま返す
  roster: RosterView, independence_ok: z.boolean(),
  questions: z.array(z.object({
    question_no: z.string(), options: z.array(z.object({ id: z.string(), label: z.string() })),
    recommended_option: z.string().nullable(), free_text_allowed: z.boolean(),
    external_index: z.number().int(),                  // 問いと理由の本文は external
  }).strict()),
  approval_scope_choices: z.array(ApprovalScope),      // 最初の範囲は ['until_merge_declaration']
  requested_at: z.string(),
}).strict();
export const PendingStampsOutput = z.object({ pending: z.array(PendingStamp) }).strict();
// 設計の要点・先送りの点・設計書の場所も external に入れる
```

```ts
export const DesignApprovalInput = z.discriminatedUnion('decision', [
  z.object({
    decision: z.literal('approve'),
    idempotency_key: IdempotencyKey,
    work_no: WorkNo,
    shown_target: ShownTarget,
    answers: z.array(z.object({
      question_no: z.string(),
      option: z.string().optional(),
      free_text: z.string().max(4000).optional(),
    }).strict()),
    post_build_review: z.literal(false),               // 製造後の監修：なし（最初の範囲は No.8 だけを通す）
    approval_scope: FirstScopeApprovalScope,           // 'until_merge_declaration' に固定（Q-31）
  }).strict(),
  z.object({
    decision: z.literal('return'),
    idempotency_key: IdempotencyKey,
    work_no: WorkNo,
    shown_target: ShownTarget,
    reason: z.string().min(1).max(4000),
  }).strict(),
]);
export const DesignApprovalOutput = z.object({
  state: TicketState,                                  // 'building' 又は 'designing'
  transition_no: z.union([z.literal(5), z.literal(6)]),
  approval_record_seq: z.number().int().positive(),
}).strict();
```

- 判定の順（3.4.2 の読替え）：①Host・Origin・Cookie（`unauthenticated`）、②冪等キー（DT-20、`caller_kind = 'ui'`）、③（PIN は作らない）、④状態、⑤対象版（`shown_target` の3つが今の値と一致。違えば `target_mismatch` と今の値）、⑥前提（全要確認事項に回答。独立性）、⑨記録（DT-11 に連鎖で1件、DT-04、DT-03、掲示板に指令の投稿、製造の担当の起動の予約）。
- 編成表の版は、設計承認で一緒に承認する（DT-05 の `approved_record_seq` にこの判子の `seq` を入れる）。最初の範囲では、編成表の判子を別に設けない（範囲書 2 の画面の項目に編成表の判子がないため）。

```ts
export const BoardOutput = z.object({
  posts: z.array(z.object({
    post_id: z.number().int(), thread_seq: z.number().int(), kind: PostKind,
    author_kind: z.enum(['supervisor', 'orchestrator', 'assignee', 'hub']),
    to: z.array(z.string()), at: z.string(), external_index: z.number().int(),
  }).strict()),
  next_after_post_id: z.number().int().nullable(),
}).strict();
```

画面は、外部データ（`external` の `untrusted_text`）を必ず文字列として表示し、HTML として解釈しない（`textContent` で入れる）。

### 7.4 画面の更新

最初の範囲では、更新の通知（DD-13）を作らず、画面が5秒ごとに GET を取り直す。

### 7.5 ハブとの接ぎ口（`contracts/ports.ts`）

```ts
export interface StampService {
  listTickets(q: { project?: string }): Promise<Envelope<TicketListOutput>>;
  getTicket(workNo: WorkNo): Promise<Envelope<TicketDetailOutput>>;
  listPendingStamps(): Promise<Envelope<PendingStampsOutput>>;
  submitDesignApproval(input: DesignApprovalInput, session: { session_ref: string }): Promise<Envelope<DesignApprovalOutput>>;
  getBoard(workNo: WorkNo, q: { after_post_id?: number; limit?: number }): Promise<Envelope<BoardOutput>>;
}
```

- Issue 4 は、HTTP の受付（Host・Origin・Cookie・合言葉・本文の確かめ）と画面を作り、`StampService` を呼ぶ。`StampService` の実装（台帳と状態機械）は Issue 2 が作る。Issue 4 は代役で試す。
- `session_ref` は Cookie の照合値の先頭16文字（DT-11 の `device`、DT-04 の `actor_ref` に使う）。

## 8. 合言葉と、秘密の値の置き場所

### 8.1 監督の領域

監督のユーザーのアプリ用の領域（macOS では、監督のホームの下のアプリケーションサポートのフォルダ）の下に `noraneko/` を作り、次を置く。パスはハブが実行時に OS のホームから組み立てる。コードと文書に固定のパスを書かない。試験のために、環境変数 `NORANEKO_HOME_DIR` で別の場所を指定できるようにする（指定があればそちらを使う）。

| ファイル | 内容 | 権限 |
|---|---|---|
| `noraneko/`（フォルダ） | ― | 0700 |
| `noraneko/passphrase` | 合言葉（1 の作り方の値、1行） | 0600 |
| `noraneko/orchestrator-token` | 統括担当の接続識別子（1行。なければ起動時に作る。あれば使い続ける。D-1） | 0600 |
| `noraneko/hub-config.json` | ハブの設定（8.3） | 0600 |
| `noraneko/ledger.sqlite`（と `-wal`、`-shm`） | 台帳 | 0600 |
| `noraneko/logs/` | ハブのログ、担当の出力、検査の出力 | 0700 |

### 8.2 合言葉の作り方と照合

1. ハブの起動時に `noraneko/passphrase` がなければ、乱数（32バイト、base64url）で作り、`O_CREAT|O_EXCL`、権限 0600 で書く。監督は、このファイルを開いて値を画面に入れる。
2. あれば読む。読む前に、所有者がハブを動かしているユーザーで、権限が 0600（グループとその他に何も許さない）であることを確かめる。違えば、起動を止めて理由を出す（自動で直さない）。フォルダ `noraneko/` も 0700 であることを確かめる。`orchestrator-token` と `hub-config.json` も同じ。
3. 照合：入力の値と保存した値のそれぞれの SHA-256 を `crypto.timingSafeEqual` で比べる（長さの違いで早く抜けない）。
4. 値はログ・応答・操作の記録に出さない。
5. 合言葉を変えるときは、ハブを止めてファイルを消し、起動し直す（作り直される）。

### 8.3 ハブの設定ファイル（`hub-config.json`）

`contracts/common.ts` に `HubConfig` のスキーマを置く。主な項目：`mcp_port`（既定 47100）、`ui_port`（既定 47101）、`launcher_command`（起動係の実行ファイルの場所）、`worker_user`（既定 `noraneko-worker`）、`launch_timeout_ms`、`return_limit`（既定3。BR-011）、`model_table: { cli: CliKind, model: string, model_vendor: 'anthropic' | 'openai' | 'google' }[]`（Copilot の行は背後のモデルのベンダーを書く）、`projects: { name, repo_path, default_base_branch, supervisor_git: {name, email}, checks: { name, argv, required, timeout_ms }[] }[]`。

- `projects` は起動時に DT-01 へ入れる（名前が同じなら場所と基底ブランチを更新）。検査のコマンドは台帳に置かず、この設定から読む（X-7）。
- 既定のポートの値は仮の値であり、Issue 2 で変えてよい。

## 9. 承認記録の連鎖のハッシュ（`contracts/chain.ts`）

### 9.1 対象の項目（5.4 のとおり）

```ts
// 9.2 の正規化で扱える JSON の値だけを許す（整数だけ。小数・NaN・undefined・関数などを型で拒む）
export type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue };
export const JsonValue: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number().int().safe(), z.string(),
  z.array(JsonValue), z.record(z.string(), JsonValue),
]));

export const ChainHashInput = z.object({
  seq: z.number().int().positive(),
  ticket_id: z.number().int().nullable(),
  kind: ApprovalKind,
  input: JsonValue,            // 入力の内容
  shown_target: JsonValue,     // 表示時の対象版
  device: z.string(),
  at: z.string(),
  prev_hash: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export const GENESIS_PREV_HASH = '0'.repeat(64);
export const CHAIN_HASH_ALGORITHM = 'sha256';
```

対象外：`project_id`、`config_version`、`invalidated_at`、`invalidated_reason`、`hash`。`project_id` と `config_version` は基本設計書 5.4 の対象の一覧に入っていないため、それに合わせる（13.1 の D-3）。

### 9.2 正規化

1. 上の8項目を持つオブジェクトを作る。
2. 正規化した JSON にする。決まり：
   - オブジェクトのキーを、UTF-16 の符号単位の順（JavaScript の既定の `sort()`）で並べる。入れ子のオブジェクトも同じ。
   - 配列の順は変えない。
   - 空白を入れない（`JSON.stringify` の既定の書き方）。
   - 数は整数（`Number.isSafeInteger`）だけを許す。小数・指数・`NaN`・`undefined` は `JsonValue` のスキーマで拒む（9.1）。`null` はそのまま `null` と書く。
   - 文字列は `JSON.stringify` の書き方のまま（Unicode の正規化はしない）。
   - これは RFC 8785（JCS）の、整数だけの場合と同じ結果になる。
3. その文字列を UTF-8 のバイト列にし、SHA-256 を計算し、小文字16進の64文字にする。
4. DT-11 の `input_json`・`shown_target_json` には、2 の正規化をした JSON の文字列を入れる。検証（PR-218）では、それを読んで 1〜3 をやり直す。

### 9.3 冪等キーの内容の要約値

DT-20 の `content_digest`：入力から `idempotency_key` を除いたオブジェクトを 9.2 の 2 で正規化し、`<操作名>\n<正規化した JSON>` の SHA-256（小文字16進）とする。

正規化とハッシュの関数そのものは、Issue 2 が `src/hub/` に作る（Issue 1 は処理の中身を作らない）。Issue 1 は、決まりを `chain.ts` の定数とコメントで示し、例の値（下）をテストの期待値として置く。

例とテストベクトル（A-21 の期待値。2026-12-09 に Node v26 で計算した値）：

- V-1：`{"b":1,"a":[2,{"d":null,"c":"x"}]}` の正規化は `{"a":[2,{"c":"x","d":null}],"b":1}`、その SHA-256 は `41f05899d3459a3ecc94ff088afcd290b9ae4f51dc9ddaa35a82a642ddb55070`。
- V-2（`ChainHashInput` の全8項目。入れ子・Unicode（絵文字を含む）・キー順・配列・null を含む）：入力は次の値。

```json
{"seq":1,"ticket_id":1,"kind":"design_approval",
 "input":{"decision":"approve","answers":[{"question_no":"Q-1","option":"a"}],"approval_scope":"until_merge_declaration","note":"猫🐈","z":null},
 "shown_target":{"roster_version":1,"design_commit":"0123456789abcdef0123456789abcdef01234567","approval_request_id":2},
 "device":"ui-session:0011223344556677","at":"2026-12-09T03:04:05.678Z",
 "prev_hash":"0000000000000000000000000000000000000000000000000000000000000000"}
```

  正規化した文字列（1行）：

```
{"at":"2026-12-09T03:04:05.678Z","device":"ui-session:0011223344556677","input":{"answers":[{"option":"a","question_no":"Q-1"}],"approval_scope":"until_merge_declaration","decision":"approve","note":"猫🐈","z":null},"kind":"design_approval","prev_hash":"0000000000000000000000000000000000000000000000000000000000000000","seq":1,"shown_target":{"approval_request_id":2,"design_commit":"0123456789abcdef0123456789abcdef01234567","roster_version":1},"ticket_id":1}
```

  SHA-256：`69394ea940b54dcc9e0cf452e3f890018b2434d87f6f7c054752cd874afca209`

Issue 1 のテストでは、本番の関数を作らず、テストの中に参照の正規化（数行）を書いてこの期待値と一致することを確かめる。Issue 2 は、本番の関数で同じ期待値が出ることをテストする。

## 10. 検査のコマンドと設定

### 10.1 package.json の主な設定

```json
{
  "name": "noraneko",
  "private": true,
  "type": "module",
  "engines": { "node": ">=24.0.0" },
  "scripts": {
    "typecheck": "tsc --noEmit",
    "lint": "biome check .",
    "format": "biome format --write .",
    "test": "node --test \"test/**/*.test.ts\"",
    "check": "npm run typecheck && npm run lint && npm run test"
  },
  "dependencies": {
    "@modelcontextprotocol/sdk": "<製造時の最新の安定版に固定>",
    "zod": "<SDK が受け付ける v4 系に固定>"
  },
  "devDependencies": {
    "typescript": "<製造時の最新の安定版に固定>",
    "@biomejs/biome": "<製造時の最新の安定版に固定>",
    "@types/node": "<engines に合う版>"
  }
}
```

- 版は `^` を付けず、厳密な版で書く。`package-lock.json` をコミットする。
- Node は 24 以上とする。理由：`node:sqlite` がフラグなしで使え、TS の型の取り除き（`--experimental-strip-types` なし）で `.ts` を直接実行でき、`node --test` がグロブを受ける版であるため。監督の Mac での確認は Node v26.14.0（基本設計書 5.1）。`.nvmrc` には `24` を書く。
- `node:sqlite` が試験的な機能として警告を出す場合でも、検査は失敗にしない。

### 10.2 tsconfig.json の主な設定

```json
{
  "compilerOptions": {
    "target": "ES2024",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "verbatimModuleSyntax": true,
    "erasableSyntaxOnly": true,
    "skipLibCheck": true,
    "types": ["node"]
  },
  "include": ["src", "test"]
}
```

- `erasableSyntaxOnly`：Node の型の取り除きで動かない書き方（`enum`、`namespace`、引数プロパティ）を型検査で拒む。列挙は zod の `z.enum` で書く。
- `exactOptionalPropertyTypes` が zod・SDK の型と合わずに通らない場合は、製造担当は外してよい。外した場合は報告に書く。

### 10.3 biome.json の主な設定

```json
{
  "files": { "includes": ["src/**", "test/**", "*.json"] },
  "formatter": { "enabled": true, "indentStyle": "space", "indentWidth": 2, "lineWidth": 120 },
  "linter": { "enabled": true, "rules": { "recommended": true } },
  "javascript": { "formatter": { "quoteStyle": "single", "semicolons": "always" } }
}
```

- `docs/`、`node_modules/`、`tools/` は対象にしない。キーの書き方は製造時の Biome の版に合わせる（`files.includes` か `files.ignore` か）。
- `npm run lint` は `biome check`（lint と整形の確かめ。書き換えない）とする。

### 10.4 .gitignore

既存の `node_modules/`、`.DS_Store` に加え、`*.sqlite`、`*.sqlite-wal`、`*.sqlite-shm`、`coverage/` を足す。

## 11. この Issue で製造するもの

処理の中身は作らない。作るのは土台と、取決めを型（zod のスキーマ）として書いたファイルだけである。

| ファイル | 内容 |
|---|---|
| `package.json`、`package-lock.json` | 10.1 |
| `tsconfig.json` | 10.2 |
| `biome.json` | 10.3 |
| `.nvmrc`、`.gitignore` | 10.1、10.4 |
| `src/contracts/common.ts` | `IdempotencyKey`、`Commit`、`WorkNo`、`Summary`、`IsoTime`、`Sha256Hex`、`ShownTarget`、`DAMM_TABLE`（10×10 の定数）、`HubConfig` |
| `src/contracts/domain.ts` | 4.1 の列挙と日本語の名前の対応表、`postKindsByRole` |
| `src/contracts/transitions.ts` | 4.2 の `TriggerOp`、`TransitionTarget`、`TransitionRow`、`TransitionTable`、`exampleRows` |
| `src/contracts/rejection.ts` | 5.4 の `RejectCategory`、名前の対応表、`retryableWithSameKey` |
| `src/contracts/envelope.ts` | 5.2 の `Outcome`、`ExternalItem`、`Rejection`、`makeEnvelope`、`Envelope<T>` の型 |
| `src/contracts/mcp-tools.ts` | 5.5 の11本の `*Shape`・`*Input`・`*HubOutput`、`toolRoles`、`mcpTools` |
| `src/contracts/launcher.ts` | 6 の8操作の `*Request`・`*Result`、`LauncherOk`、`LauncherErr`、`LaunchFrame`、`LauncherOperationName`、操作名から要求のスキーマへの対応表 |
| `src/contracts/ui-api.ts` | 7 の入出力のスキーマ、API の一覧の定数（メソッド、パス、Cookie の要否） |
| `src/contracts/ledger-schema.ts` | 3.2 の CREATE 文を文字列の配列 `LEDGER_DDL` として置く。`USER_VERSION = 1`。JSON の列の中身のスキーマ（`AcceptanceJson`、`PauseReasonsJson`、`ScopeWaitJson`、`RefsJson`、`DeliveryReportJson` など） |
| `src/contracts/chain.ts` | 9 の `ChainHashInput`、`GENESIS_PREV_HASH`、`CHAIN_HASH_ALGORITHM`、正規化の決まりのコメント |
| `src/contracts/ports.ts` | 6.5 の `LauncherPort`、`HubGitPort`、7.5 の `StampService`（型だけ） |
| `src/contracts/index.ts` | 再輸出 |
| `src/hub/index.ts`、`src/launcher/index.ts`、`src/hubgit/index.ts`、`src/ui/index.ts` | 空の骨組み（`export {};` と、持ち主の Issue を書いたコメント1行） |
| `test/contracts/*.test.ts` | 12 の受け入れ条件を確かめるテスト |

作らないもの：台帳を開く処理、状態機械、31本の中身、MCP のサーバー、起動係の本体、画面、ハッシュと Damm の計算の関数、正規化の関数。

## 12. 受け入れ条件

検収担当は、リポジトリの根で、次を1項目ずつ実行して確かめる。Node は 24 以上を使う。

| 番号 | 確かめること | コマンド・手順 | 期待する結果 |
|---|---|---|---|
| A-1 | 依存を入れられる | `npm ci` | 終了コード 0 |
| A-2 | 検査のコマンドがすべて通る | `npm run check` | 終了コード 0。型検査、lint、テストの順に走る |
| A-3 | 型検査が単独で通る | `npm run typecheck` | 終了コード 0 |
| A-4 | lint と整形が単独で通る | `npm run lint` | 終了コード 0 |
| A-5 | テストが単独で通り、1件以上ある | `npm test` | 終了コード 0。`# pass` が1以上、`# fail 0` |
| A-6 | 型検査が誤りを見つける（検査が働いている） | `src/contracts/` の下に `const x: number = 'a';` だけの一時ファイルを置いて `npm run typecheck` を実行し、ファイルを消す | 0 以外で終わる。消した後は 0 |
| A-7 | フォルダの構成が 2.1 のとおり | テスト（`test/contracts/layout.test.ts`）：`git ls-files --cached --others --exclude-standard src test` の出力を、テストに書いた期待の一覧（11 の表の `src/` と `test/contracts/` のファイル）と比べる | 期待の一覧のファイルがすべてあり、`src/` の下に一覧にないファイルがない（`test/contracts/` の下のテストファイルの追加は許す） |
| A-8 | 取決めのファイルに処理の中身がない | テスト（`layout.test.ts`）：`src/contracts/*.ts` の各ファイルから `import`・`export … from` の指定子を正規表現で抜き出し、許可一覧（`zod`、`./` で始まる同じフォルダの `.ts`）と比べる | 許可一覧にない指定子が0件（`node:` で始まるもの、`@modelcontextprotocol/sdk`、`../` を含むものはすべて不合格） |
| A-9 | 台帳の定義が SQLite で通る | テスト（`test/contracts/ledger-schema.test.ts`）：メモリーの `DatabaseSync(':memory:')` で `LEDGER_DDL` をすべて実行する | 例外なし。`sqlite_master` に 3.2 の表（projects、tickets、transitions、rosters、roster_slots、assignees、launches、clones、posts、approval_requests、open_questions、approval_records、deliveries、check_runs、check_items、idempotency、operation_log の17）がある |
| A-10 | DT-04 と DT-11 に全項目がある | 同じテストで `PRAGMA table_info` を見る | transitions と approval_records に 3.2 の列がすべてある |
| A-11 | STRICT と CHECK が働く | 同じテストで、`tickets.state` に定義にない値を入れる行と、`approval_records.seq` に文字列を入れる行を試す | どちらも例外になる |
| A-12 | 列挙の数が要件と合う | テスト（`domain.test.ts`） | `TicketState` が12、`Route` が3、`ApprovalScope` が4、`PostKind` が8、`RejectCategory` が14、日本語の名前の対応表がすべての値を持つ |
| A-13 | 遷移の表の型と例 | テスト（`transitions.test.ts`） | `exampleRows` の2行が `TransitionRow.parse` を通る。`no: 32` の行、定義にない項目を持つ行、`steps` に `commit` が0個又は2個ある行、`commit` の後に `record` がある行は通らない。`TransitionTable` が30行の配列を拒む |
| A-14 | MCP 11本がそろう | テスト（`mcp-tools.test.ts`） | `mcpTools` が11件で、名前が 5.3 の11個と一致する。`toolRoles` が 5.3 の表と一致する（submit_verdict は `['accept']` だけ、declare_mergeable は `['orchestrator']` だけ、など全件） |
| A-15 | MCP の入力の検査 | 同じテスト。各ツールについて正しい例1件と誤った例1件 | 正しい例は `parse` を通る。冪等キーのない状態変更の入力、定義にない項目のある入力、501字の `summary`（絵文字など符号位置の数で数える例を1件含む）は通らない |
| A-16 | SDK に渡せる形 | 同じテスト。SDK の低水準の `Server` を作り、`tools/list` の処理に `mcpTools` の11件を `z.toJSONSchema` で変えた一覧を登録し、`tools/call` の処理を何もしない関数で登録する（5.6） | 例外なし。各 `inputSchema` が `type: 'object'` で `additionalProperties: false` を持つ |
| A-17 | 応答の3部分の形 | テスト（`envelope.test.ts`） | `outcome: 'rejected'` で `rejection` がないもの、`outcome: 'accepted'` で `rejection` があるものは通らない。`external` の要素に `untrusted_text` と `author_kind` がある |
| A-18 | 起動係8操作 | テスト（`launcher.test.ts`） | 操作名が8つ（`create-clone`、`write-file`、`launch-cli`、`clone-status`、`make-delivery-commit`、`run-checks`、`kill-process-group`、`verify-instructions`）。各操作の正しい例が通り、`write-file` の `rel_path` に `../x` を持つ例は通らない。`launch-cli` の `env` に決まった2つ以外の名前がある例は通らない。`LaunchFrame` の5種類の例が通る |
| A-19 | 判子の API | テスト（`ui-api.test.ts`） | 7.2 の8本が定数にある。`DesignApprovalInput` は、`approval_scope: 'until_build'` を拒み、`idempotency_key` か `shown_target` のないものを拒む。承認・差し戻しの正しい例が通る |
| A-20 | 作業番号の形と Damm の表 | テスト（`common.test.ts`） | `NRK-0001234` が `WorkNo` を通り、`NRK-12345`（桁不足）と `nrk-0001234` は通らない。`DAMM_TABLE` が10×10で、各行・各列が0〜9を1回ずつ含み、対角がすべて0。表を使って `000123` を手で順に引いたテストの値が 4 になる（テストの中に数行の参照の計算を書いてよい。本番の関数は作らない） |
| A-21 | 連鎖の型とテストベクトル | テスト（`chain.test.ts`） | `GENESIS_PREV_HASH` が `'0'` 64個。`ChainHashInput` が8項目だけを持ち、`invalidated_at` を持つ入力を拒む。`input` に小数（`1.5`）や `NaN` を含む入力を拒む。9.3 の V-2 の入力が `ChainHashInput` を通り、テストの中の参照の正規化で V-1・V-2 の正規化文字列と SHA-256 が本書の期待値と一致する |
| A-22 | ホームディレクトリ名と絶対パスを書いていない | `git ls-files --cached --others --exclude-standard -z \| xargs -0 grep -nE "/(Use)rs/\|/(hom)e/"`（正規表現を括弧で分け、この行自身に当たらないようにしている。`node_modules` は除外される） | 何も出さず、grep の終了コードが 1 |
| A-23 | 依存の向き | `grep -rE "from '\.\./(hub\|launcher\|hubgit\|ui)/" src/contracts` | 何も出さない |
| A-24 | コミットの形 | `git log main..HEAD` | 種別＋日本語の要約。`Co-Authored-By:` がある（AGENTS.md 6） |

A-16 の SDK の登録が、zod と SDK の版の組合せで通らない場合は、製造担当は版の組合せを変えて通す。通せなければ止めて報告する（取決めのスキーマの形を変えない）。

## 13. 判断を先送りした点・監督に判断を求める点

### 13.1 監督に判断を求める点

| 番号 | 点 | この設計書の案 | ほかの案 |
|---|---|---|---|
| D-1 | 統括担当の接続識別子を、ハブの起動のたびに作り直すか | **採用（監督 2026-12-09、設計承認時）**：ファイルがなければ作り、あれば使い続ける。漏れたときはファイルを消して起動し直す（5.1） | 起動のたびに作り直し、ファイルを上書きする（監督は起動のたびにアプリの設定を入れ直す） |
| D-2 | 編成表の承認を、設計承認の判子で一緒に行う（7.3） | 範囲書 2 の画面に編成表の判子がないため、設計承認の入力の `shown_target.roster_version` で一緒に承認する | 編成表の判子を画面に足す（範囲書の変更） |
| D-3 | 連鎖のハッシュの対象に、`project_id` と `config_version` を入れない | 基本設計書 5.4 の一覧どおり入れない | 入れる（チケットに属さない記録の帰属も守れる。基本設計書 5.4 との差になる） |
| D-4 | ポートの既定値 47100（MCP）、47101（画面） | 仮の値 | ほかの値 |
| D-5 | 画面のセッションの期限を最後の使用から12時間 | 12時間 | もっと短く、又はハブの停止まで |
| D-6 | Node の要件を 24 以上とする | 24 以上 | 監督の Mac と同じ 26 以上に絞る |
| D-7 | 最初の範囲では、検収の同じベンダー・別モデルの例外（AC-009c）を受け付けない（3.2 の DT-05 の下） | 受け付けない。`same_vendor_exception` は入力にあれば拒否、列は常に0 | 例外の申請と判子を作る（画面の判子が増える） |
| D-8 | Copilot の独立性を、CLI の提供元（github）ではなく背後のモデルのベンダー（`model_vendor`）で比べる | `model_vendor` で比べる。モデル表に Copilot の各モデルの背後のベンダーを書く | CLI の提供元で比べる（Copilot は常に別ベンダー扱いになり、同じモデルを別の CLI で使う抜け道になる） |
| D-9 | 指示ファイル（`AGENTS.md`）の照合で違いがあれば、起動を拒否する（6.6） | 起動しない。DT-22 と掲示板のハブの投稿に残し、チケットはその状態のまま止める。監督が対処し、試験のチケットを作り直す | 記録だけして起動する。又は一時停止を作る（範囲書では後回し） |
| D-10 | 範囲書 5 の「4つのCLIを担当に充てて」と、編成枠3つ（設計・製造・検収）・交代なしの設計の関係 | 統括担当のセッションを4つ目と数える。統括担当を動かすアプリ（CLI）と、3つの枠の CLI が4つとも違うように、Issue 5 で充てる | 試験のチケットを2件以上流して4つの CLI を3枠に順に充てる。又は交代を最初の範囲に入れる（範囲書の変更） |
| D-11 | MCP の窓口に SDK の低水準の `Server` を使う（5.6） | 低水準の `Server` で `tools/call` の元の引数を `.strict()` のスキーマで確かめる | 高水準の `McpServer.registerTool` を使い、定義していない項目の拒否を諦める（表D7-1 の「定義していない項目がある」を満たせない） |

### 13.2 先送りした点（ほかの Issue の設計で決める）

| 番号 | 点 | 決める Issue |
|---|---|---|
| P-1 | 遷移の表31本の中身（4.2 の型に合わせて書く） | Issue 2 |
| P-2 | （本書の 5.6 で決めた） | ― |
| P-3 | （本書の 6.6 で決めた。D-9） | ― |
| P-4 | （本書の 3.2 の独立性の判定で決めた。D-8） | ― |
| P-5 | 起動係の設定ファイルの形（許された CLI の絶対パスと引数の形、PATH、作業の根、`write-file` の許可一覧）と、`sudo` の1行の内容（監督が置く） | Issue 3 |
| P-6 | 4CLIの起動コマンドのひな形と、MCP の接続設定のファイル（どこに何を書くか。識別子を設定ファイルに書くか環境変数で渡すか） | Issue 3 |
| P-7 | フックと外部プログラムを働かせない Git の呼び方の具体（`make-delivery-commit`、`create-clone`） | Issue 3 |
| P-8 | （本書の 6.5 で決めた。`fetchDelivery` と `advanceWorkBranch` に分ける） | ― |
| P-9 | （本書の 6.4 の下で決めた。起動係が内容を返し、ハブが書く） | ― |
| P-10 | （本書の 6.5 で `MergeEvidence` の構造と、試行時の主体の証拠の扱いを決めた。Git の具体の命令は Issue 3） | ― |
| P-11 | 画面の見た目、表示の言葉 | Issue 4 |
| P-12 | 起動の予約（DT-21）を台帳に置くか。最初の範囲では範囲書の表に DT-21 がないため、ハブのメモリーに持つ前提とした。ハブが落ちたら作り直す（範囲書 3） | Issue 2 |
| P-13 | 同時起動の上限を置くか（置けば `limit` の区分を使う） | Issue 2 |
| P-14 | （本書の 3.2 の DT-20 の下で決めた。`retryable`） | ― |

### 13.3 この設計書で【設計案】として置いたもの（承認後も確定ではない）

本書の取決めはすべて【設計案】である。特に、MCP の入出力（表D6-2 自体が【設計案】）、拒否の区分のコード値、起動係の操作名と出力の形、判子の API のパスと入出力、台帳の列名と型、正規化の決まり、作業番号の表記（DD-28 の表記は【設計案】）、承認スコープ4区切り（Q-31）は、試行の結果で変えうる。
