# Issue 17 設計書：担当に見せる道具の形の作り分け（M1-3）

| 項目 | 内容 |
|---|---|
| 版 | 1.0 |
| 日付 | 2026-12-11 |
| 作成 | Claude Opus（設計担当） |
| 状態 | 承認済み（2026-12-11。監督の設計承認による）。Q5 の直しは再レビューを受けていない（首席の指示により、統括担当が差分で確かめる） |
| 出発点 | `main` の `640ed7c` |

## 1. 目的

担当（設計・製造・検収）が道具を呼ぶとき、最初の1回を入力の形の誤りで拒否されないようにする（DD-53）。守りはハブの検証（`tools/call`）に置いたままにする。そのうえで、`tools/list` で見せる入力の形と説明文を、役割と起動の目的ごとに作り分ける。

規模はロードマップ（`docs/roadmap.md` 3節の M1-3）で「小」。作り込みは費用対効果で決める。

## 2. 範囲

| 区分 | 内容 |
|---|---|
| 入れる | ①`tools/list` の `inputSchema` と `description` を、役割と起動の目的（作業・回答）で作り分ける（各相手に見える道具すべてに説明文を付ける）。②回答の起動の指示文2か所に、`get_board` の呼び方の1文を足す（4.4）。③自動試験。④実機の確認スクリプト `m12-*` に、判定 J-07（最初の呼出し）と証拠の控えを足す（4.5） |
| 入れない | `tools/call` の検証の順序・拒否の区分・条件の名前と、検証に使う定義（3節・4.3）。ただし、未知の道具名の呼出しを台帳に記録する1か所だけを足す（4.5.5。応答と検証は変えない）。道具の追加・削除。作業の起動の指示文（4.4 の理由）。`brief.json` を読めなかった件（12節「次へ回すもの」） |

Issue の「順序」のとおり、M1-2（Issue 16）と同じファイルを直す。そのため製造は、#16 の J-01〜J-06 の正式な記録と、#28 の通しが済んでから始める、としていた。この前提は満たされた（#16 の通しと #28 の通しは合格で済んだ。首席統括担当の伝達による）。

実機の予定：実機の通し（AC-J0〜J3）は、Issue #40（Copilot の担当が依頼票 `brief.json` を読めない件）の直しと併せて、後で1回で流す。製造の PR は実機を待たずに出し、PR では AC-J0〜J3 を「未検証」と書く。

## 3. 分かっている事実

### 3.1 いまのコード（`640ed7c` で読んだ）

- `src/hub/mcp.ts` 89〜96行の `tools/list` は、役割で道具を絞る（`isRoleAllowed`）。回答の起動（`isAnswerOnlyLaunch`、`src/hub/operations.ts` 87行）では、`get_board` と `post_message` だけにする。`description` は道具名そのまま。`inputSchema` は `z.toJSONSchema(z.object(t.shape).strict(), MCP_JSON_SCHEMA_OPTIONS)` で作る。
- 役割ごとに見える道具（`src/contracts/mcp-tools.ts` の `toolRoles`）は次のとおり。
  - 統括：8本（`post_contract`・`propose_roster`・`decide_return`・`post_message`・`get_board`・`submit_approval_request`・`declare_mergeable`・`wait_for_event`）。
  - 設計・製造：各5本（`register`・`claim_contract`・`submit_deliverable`・`post_message`・`get_board`）。
  - 検収：5本（`register`・`claim_contract`・`submit_verdict`・`post_message`・`get_board`）。
  - 回答の起動：2本（`get_board`・`post_message`）。
  - 全役割の合計が12本。
- `GetBoardShape`（一覧用の平たい形）は、`scope` に `tickets`・`thread`・`my_queue` の3つを持ち、`project`・`work_no` も持つ。担当にもこのまま見える。検証の型 `GetBoardOrchestratorInput`（`mcp-tools.ts` 276〜291行）の分岐は2つ。`tickets` の分岐は `project`（任意）だけを持つ。`thread` の分岐は、`work_no`（必須）・`after_post_id`（任意）・`limit`（任意、既定100）を持つ。担当用 `GetBoardAssigneeInput`（296〜311行）は、`thread`・`my_queue` とも `after_post_id`・`limit` だけを持つ。
- `SubmitVerdictShape` も平たい形で、`target_commit`・`summary`・`findings`・`proposed_return` がすべて任意に見える。検証は `SubmitVerdictInput`（`verdict` による判別共用体、`.strict()`）で行う。
- `SubmitDeliverableShape` の `design` は任意に見える。しかしハブは、設計の納品では必須、製造の納品では禁止とする（`operations.ts` 1082〜1086行、`missing_design_meta`・`unexpected_design_meta`）。
- `PostMessageShape` の `work_no` は任意に見える。しかし担当が渡すと `work_no_forbidden`、統括が省くと `work_no_required` で拒否される（`operations.ts` 2222〜2226行）。`kind` は8種すべて見えるが、使える種類は役割で決まる（`src/contracts/domain.ts` 173行 `postKindsByRole`）。回答の起動では `answer` 以外を拒否する（2228行）。
- `reply_to_post_id` は、`kind` が `answer` 以外なら `reply_to_not_allowed` で拒否される。`answer` で省いた場合のふるまい（`operations.ts` 2311〜2350行）：自分の投稿した質問を除いた未回答の質問が1件ならその質問に結び付ける。0件なら結び付けない。複数あれば `reply_to_required` で拒否する（2340〜2350行）。
- `wait_for_event`（`operations.ts` 2354〜2400行）は、`after_event_id`（省けば0）より後の投稿を返し、`work_no` を渡したときだけそのチケットに絞る。宛先では絞らない。
- `tools/call` の `get_board`（`mcp.ts` 131〜156行）は2段で判定する。担当用の型で通らず統括用の型で通る入力は `forbidden`／`orchestrator_scope_forbidden`。どちらでも通らなければ `invalid_input`／`invalid_arguments`。未知の道具名は `McpError` を投げ、`operation_log` に残らない（106〜109行）。
- 指示文
  - 作業の起動：依頼票の `hub.task` に、`get_board` の呼び方（`src/hub/jobs.ts` 72〜73行 `GET_BOARD_INSTRUCTION`）が入る。検収では `submit_verdict` の分岐（75〜76行）も入る。
  - 回答の起動：`hub.task`（`jobs.ts` 104行 `ANSWER_TASK_INSTRUCTION`）と引数の文（`src/hub/main.ts` 148〜149行 `buildAnswerPrompt`）は「`scope=thread` で呼ぶ」とだけ書く。`work_no` と `project` を渡さないことは書いていない。
  - 作業の起動の引数の文（`buildWorkerPrompt`）は `get_board` に触れない。
- 依頼票の作り（`jobs.ts` 1474〜1526行）
  - 回答の起動：`hub.work_no` を持ったまま、`hub.task` を回答用に替える（1507〜1510行）。
  - 作業の起動で、起こした元の投稿（`wake_requests`）があるとき：前置き（回答が付いた旨など）を `PHASE_TASK_INSTRUCTIONS` に足す（1519〜1526行）。
  - #28 の再開の判子（`src/hub/stamps.ts` 1642〜1661行）が作る予約：目的が `work` で、`wakeRequestIds` を持たない。そのため再開の後の起動の `hub.task` は、前置きの無い `PHASE_TASK_INSTRUCTIONS` そのままになる。
- 起動の出力の保存（`src/hubgit/launch-output.ts`、#33）には限界がある。
  - 量：1本につき先頭 64 KiB と末尾 192 KiB だけを残す。
  - 本数：200本を超えると古いものから消す。
  - 失敗：保存に失敗しても起動は続く（#33 の AC-B2・B4・B5）。

### 3.2 実機での誤り

| 記録 | CLI | 起動 | 最初の呼出しの誤り |
|---|---|---|---|
| 段階1の通し1回目・2回目（`docs/poc/issue-5-e2e.md` 7節の M-11 と、その下の段落） | Copilot（検収） | 作業 | `get_board` を統括用の形で呼び `orchestrator_scope_forbidden`。`submit_verdict` の最初の1回が `invalid_input`。2回とも |
| #16 の通し（2026-12-11。試験用の領域の台帳 `operation_log` を読取り専用で確かめた） | codex（設計） | 回答（起動2） | `get_board` が `orchestrator_scope_forbidden`。出し直しで成功 |
| 同上 | copilot（検収。Gemini） | 作業（起動4） | `get_board` が `orchestrator_scope_forbidden`。出し直しで成功。`submit_verdict` は1回で成功 |

起動1（codex・設計・作業）と起動3（codex・製造・作業）は、拒否が無かった。

### 3.3 原因の見立て（推測を含む）

1. **一覧の形が統括用の入力を見せている（確か）。** 担当に見える `get_board` の形に、`work_no`・`project`・`scope=tickets` がある。依頼票には作業番号（`hub.work_no`）があるので、`work_no` を添えるのは自然な誤りである。3件すべてに共通する。
2. **回答の起動の指示文に、`work_no` を渡さない旨が無い（確か）。** 起動2の誤りは、これと1の組合せで説明できる（推測）。
3. **依頼票を読めないと、指示文の注意が届かない。** 起動4の出力に、`brief.json` を読めなかったという語りがある（統括担当の確認。本設計担当は出力を開いていない）。この場合、担当の手掛かりは一覧の形と説明文だけになる（推測）。段階1の Copilot の誤りも、依頼票の注意（A-12・A-13）が効かなかった点で同じ型と見る（推測）。
4. **説明文が無い（確か）。** `description` が道具名だけなので、分岐の必須の項目（`submit_verdict`）や、役割で変わる項目（`submit_deliverable` の `design`）を、一覧から知る手段が無い。

したがって、効き目の主は「一覧の形と説明文の作り分け」（1・4）とし、指示文の直し（2）は小さな補いとする。

## 4. 方式

### 4.1 一覧の作り方

- `src/contracts/mcp-tools.ts` に、一覧に見せる形（以下「見せる形」）と説明文を、道具と見せ方の区分ごとに持たせる。
  - 区分は `orchestrator`・`assignee_work`（設計・製造・検収の作業の起動）・`assignee_answer`（回答の起動）の3つ。
  - 役割で変わる部分（`submit_deliverable` の `design`、`post_message` の `kind`）は、役割で引く。
  - 型の名前は製造に任せる。
- 見せる形と説明文は、新しい定義として足す。検証に使う既存の定義（`toolRoles`、各道具の `roles`・`input`・`inputsByRole` と、それが参照する zod 型）は変えない（AC-A7）。
- `src/hub/mcp.ts` の `tools/list` は、いまの絞り込み（役割、回答の起動）を変えない。`description` と `inputSchema` だけを、見せる形から作る。`MCP_JSON_SCHEMA_OPTIONS` は今のまま使う。
- **見せる形の約束**（JSON Schema に出ない制約があるので、「検証の型より狭い」とは言わない）は次の2つ。
  - (a) **見せる項目の名前と列挙値は、その相手に許される範囲を超えない。** 項目は、その相手が検証のどこかの分岐で渡せる項目に限る。列挙値は、その相手に許される値に限る。
  - (b) **説明文のとおりに作った、分岐ごとの代表の入力は、検証を通る。**
  - 平たい形では、分岐の必須（`submit_verdict`、統括の `get_board`）や、字数・重複などの制約（`summary` の500字、`propose_roster` の枠の重複、`refine`）は表せない。これらは説明文と検証に任せる。
- `tools/call` は変えない（4.3）。

### 4.2 JSON Schema の出し方

| 案 | 内容 | 手間 | 効き目と危うさ |
|---|---|---|---|
| A（推す） | どの道具も、最上位は `type: "object"` の平たい形1つにする。役割で要らない項目は形から外す。分岐で必須が変わる項目は任意として出し、説明文と項目ごとの `description` に、分岐ごとの必須を書く | 小 | 4つの CLI のどれでも受け取れる見込みが高い。最上位が object の平たい形は、いまも受け取られている（段階1と #16 の通しで、codex・copilot・agy が道具を呼べた実績。claude は担当としての実績なし）。分岐の誤りは形では防げず、説明文に頼る |
| B | 分岐のある道具（`submit_verdict`）だけ、`oneOf`（又は `anyOf`）で分岐ごとの形を出す | 小〜中 | 形で分岐を示せる。ただし、最上位の `oneOf`／`anyOf` を受け付けない、又は落とす CLI・モデルの API がある、という話がある（未確認。4つの CLI のどれがどう扱うかは確かめていない）。受け付けない場合、その道具が一覧から消えるか、起動が失敗するおそれがある |

**推す案は A。** 理由は3つある。
- 今日の誤りの主は `get_board` である。担当用の2つの分岐（`thread`・`my_queue`）は項目が同じなので、平たい形でも正確に表せる（`scope` の列挙を絞るだけ）。
- `submit_verdict` は今日は1回で通った。説明文で足りるかは、実機で測ってから B を考えれば足りる。
- B は各 CLI の受け取り方の調べが要り、小さな Issue に見合わない。

### 4.3 守りはハブの検証のまま

`tools/call` の次の検証は、コードを変えない。
- ①役割照合（`role_forbidden`）。
- ①b 回答の起動の照合（`answer_only_launch`）。
- ②形の検証（`get_board` の `orchestrator_scope_forbidden`・`invalid_arguments`、ほかの道具の `invalid_arguments`）。
- ③失効の扱い。
- 各処理の中の検査（`work_no_forbidden`、`missing_design_meta` など）。

見せる形は検証に使わない。検証に使う定義も変えない（4.1）。`tools/call` に足すのは、未知の道具名の記録の1か所だけである（4.5.5。応答・検証の順序・拒否の区分と条件は変えない）。

固定の方法：
- 自動試験で、一覧に無い入力を `tools/call` に直接送り、今と同じ区分・条件で拒否され、`operation_log` に拒否の行が残ることを確かめる（AC-A6）。
- PR の差分で、検証の処理と定義が変わっていないことを検収が確かめる（AC-A7）。

### 4.4 起動の目的・再開と、指示文

| 起動 | 見せる道具 | 見せる形・説明 |
|---|---|---|
| 作業（初回・起こした元の投稿のある再起動・#28 の再開の後） | 役割の道具（今と同じ） | `assignee_work` の形と説明。再開の後も目的は作業で、依頼票は前置きの無い作業の文になる（3.1）ので、作業の起動と同じにする。再開で見せ方を変える理由は見当たらない |
| 回答（#16・#33） | `get_board`・`post_message`（今と同じ） | `assignee_answer` の形と説明。`post_message` の `kind` を `answer` だけにし、`reply_to_post_id` の説明を厚くする |

指示文：

- **直す（範囲に入れる）。** 回答の起動の2つの文（`ANSWER_TASK_INSTRUCTION` と `buildAnswerPrompt`）の `get_board` の箇所に、「`work_no` と `project` は渡さないでください」の旨を足す。今日の起動2の誤りへの直接の手当てで、#33 の照合の試験（`test/hub/answer-prompt.test.ts`）の延長で済む。
- **直さない。** 作業の起動の文。依頼票には既に注意があり（3.1）、効き目の主は一覧の作り分けにある。#33 の AC-A3（作業の起動の引数の文が版0.1 と同じ）を崩す費用にも見合わない。実機で作業の起動の誤りが残れば、11節の先送りの扱いにする。

### 4.5 実機の確かめ方

| 案 | 内容 | 手間 | 効き目 |
|---|---|---|---|
| A（推す） | `m12-*` の通しを土台にする。`m12-3-check.ts` に判定 J-07（最初の呼出し）を足す（`m12-*` の既存の判定は J-01〜J-06）。J-07 の合否は、台帳から機械的に出す J-07a だけで決める（Q5 の監督の決定）。控えた出力は、検収担当が読んで所見（J-07b。合否に数えない）を記録する。通しは1回で、claude・codex・copilot の3つを測る（4.5.1） | 小〜中（判定の関数1つ、控えの関数1つ、ログインの確かめの入口1つ、未知の道具名の記録の1か所。監督が流すのは、今までどおりスクリプトと、スクリプトが出す行だけ。監督への問いは足さない） | Issue の条件3の「実機の通し」をそのまま満たす（AGY の分を除く。6節）。作業の起動・回答の起動・検収の分岐を、本物の流れで踏む |
| B | `m33-answer-live.ts` に倣った小さなスクリプト（CLI を1本ずつ、起動係を通さずに起こす）を足し、4つの CLI を `--cli` で回す | 中（新しいスクリプト1本と試験） | 速く回せるが「通し」ではないので、条件3の合否には使えない。補いにしかならない |

**推す案は A。** 案B は、A で誤りが出たときに原因の切り分けが要るなら、その時に足す（12節）。

**判定の優先（J-07a）。**
1. 確かめた誤りが1件でもあれば「不合格」。覆いの要件に欠けがあっても、不合格を優先する。
2. 1に当たらず、覆いの要件に欠けがあれば「未検証」。
3. 覆いの要件を満たし、誤りが無ければ「合格」。

J-07 は J-07a の判定そのままとする（Q5 の監督の決定。条件3は、台帳に残る範囲で判定する）。J-07b（検収担当の所見）は合否に数えない。

#### 4.5.1 通しの回し方（監督の決定。9節の Q2）

通しは1回にし、AGY は後で測る（監督の決定。9節の Q2）。

| 準備（1本目）の引数 | 覆う CLI |
|---|---|
| `--roster design=claude:default,build=codex:default,accept=copilot:GeminiAPI/gemini-4-neon` | claude、codex、copilot |

関数で確かめたこと：
- 確かめた方法：設計担当が、純関数 `parseRosterSpec`（`src/hubgit/verify/m12-common.ts` 130行）を、上の `--roster` の値で `--vendor` なしで実行した。その結果に `rosterIndependenceProblems`（同 206行）を当てた。
- 結果：解析は通った。提供元は、設計 `anthropic`、製造 `openai`、検収 `google` になった。3つとも既知の提供元の表（同 110〜115行 `KNOWN_MODEL_VENDORS`）にあるので、`--vendor` は要らない。独立性の問題は0件だった。
- 検収のモデル名 `GeminiAPI/gemini-4-neon` は、既定の検収のモデル `COPILOT_MODEL`（同 19行）と同じ値である。
- 準備のスクリプトそのものは流していない。台帳の履歴による判定（BR-058）は、準備では見ない。

覆う組（`m12-*` の既存の流れでは、統括から設計担当へ宛先付きの質問が出て、回答の起動が1回起きる。#16 の J-04 の対象）：

| 起動 | 段階 | 目的 | CLI |
|---|---|---|---|
| 設計の作業 | design | work | claude |
| 設計担当への質問の回答 | design | answer | claude |
| 製造の作業 | build | work | codex |
| 検収の作業 | accept | work | copilot（Gemini） |

AGY は今回測らない。AC-J3 では AGY の分を「未検証」と記録し、合格に数えない。Issue の条件の「4つの CLI」は読み替えず、未達の分として残す。枠に余裕のあるときに、AGY を充てた通しを足して測る。合わせ方の決まりは AC-J3 に書く。

**受注者が claude を起こせるかの確かめ（通しの準備の前に流す）。**

起動係の起こし方（実物で読んだ）：
- 実行ファイル：起動係の設定（`launcher-config.json` の `clis.claude.executable`）にあるもの。
- ユーザーと環境：受注者ユーザーとして、`HOME` を受注者のホーム、`PATH` を設定の値にした最小の環境（`src/launcher/config.ts` 345〜355行 `buildBaseEnv`）。
- 引数：`-p <指示文> --mcp-config … --strict-mcp-config --setting-sources project …`（`src/hub/main.ts` 182行〜）。
- いまの準備（`m12-1-prepare.ts` 158〜164行）は、実行ファイルが設定にあることだけを確かめる。編成の取込み（1-2 の sudo の行、206行）より前の段でも、ログインは見ない。

そこで、1本目に入口 `--check-login` を足す。
- この入口は、結果ファイルを読まず、作らない。編成も取り込まない。起動係の設定から claude の実行ファイルを読み、次の1行を `showSudoBlock` で出して終わる（終了コード0）。
- 監督はこれを、通しの準備（1本目の本来の流し）の **前に** 流す。その結果を見てから、どの編成で1本目を流すかを決められる。
- 別のスクリプトではなく入口にした理由：起動係の設定の読み方と `m12Layout` を、そのまま使えるため。
- 出す行の形（実行ファイルと受注者の名は、スクリプトが埋める。監督は手で置き換えない）：

```
sudo -u noraneko-worker -H /bin/sh -c 'cd / && "$1" -p "OK とだけ答えてください" >/dev/null 2>&1' sh '<起動係の設定の claude の実行ファイル>'; printf 'claude_start_exit=%s\n' "$?"
```

この行の性質：
- 行は `sudo ` で始まるので、`showSudoBlock`（`m12-common.ts` 725行）の空行の決まりに乗る。
- 実行ファイルのパスは単一引用符で囲む。パスに単一引用符が含まれるときは、行を出さずに止まる（終了コード1）。
- 出力の本文は捨て、終了コードだけを表示する。認証の中身も応答の文も出さない。
- zsh・bash の両方で通る。
- この行は、起動係の実際の起こし方と同じではない。違いは次のとおり。
  - `PATH` と環境：最小の環境ではなく、sudo の既定の環境になる。
  - カレント：作業クローンではなく `/` になる。
  - 引数：MCP の設定などを渡さない。
- そのため、終了コードが0なら「受注者として claude を起こし、1回応答させられた」と記録する。0でなければ「claude を起こせなかった（原因は未特定。未ログインとは断定しない）」と記録する。
- `launcher-setup.md` 1.3 節に、初回は未ログイン扱いになることがある、と注意がある。これに倣い、0でなければ同じ行をもう1回流し、2回目の結果を記録する。
- 未ログインのときの終了コードは未確認である。
- 設計担当は、この行を流していない。受注者の認証のファイルも読んでいない。

**claude を起こせなかったときの代わりの編成。**
- 1本目を `--roster` なし（既定。設計 codex・製造 codex・検収 copilot）で流す。`--check-login` は結果ファイルを作らないので、`--reset` は要らない。
- 前に1本目を流して結果ファイルが残っている場合は、今までどおり `--reset` を付ける。
- このとき回答の起動は codex になり、J-04 と J-07a の回答の起動の覆いは codex で満たす。
- claude の分は、AGY と同じく「未検証」と記録する（AC-J3）。

スクリプトの既存のふるまいは、そのまま使う（新しく作らない）。
- `sudo` の行を1行ずつ空けて出す。
- 合言葉を試験用に固定する。
- `--cleanup-only` で片付ける。

#### 4.5.2 「最初の呼出し」の定義（J-07a。機械的な判定）

1. 対象：その通しの台帳の `operation_log` のうち、`caller_kind = 'launch'` の行。ただし `result = 'in_progress'` の行は除く（冪等の再送で「処理中」を返したときの行で、呼出しの成否ではない）。未知の道具名の行（4.5.5）も対象に入る。
2. 組：`(caller_ref, operation)`。`caller_ref` は起動記録の id（`src/hub/auth.ts` 45行）なので、起動ごと・道具ごとの組になる。
3. 最初の呼出し：組ごとに `id` が最小の行。
4. 誤り：最初の呼出しの `result` が `rejected` のもの。**拒否の区分で除外しない**（`forbidden`・`invalid_input` に限らず、状態や失効の拒否も数える）。区分と条件は表示する。2行目以降の拒否は数えない。
5. 覆いの要件：
   - その通しで担当に充てた CLI ごとに、少なくとも1つの組がある。
   - 目的が `answer` の起動（`launches.purpose`）に、少なくとも1つの組がある。
   - 欠けていれば、誤りが無くても J-07a は「未検証」とする（4.5 の判定の優先の2。合格に数えない）。
6. 表示：組ごとに、CLI・起動の目的・道具・結果・区分・条件を並べる。

順序の入れ替わり：
- `id` は記録の順で、呼出しを始めた順とは限らない。例：同じ起動から別の冪等キーで同じ道具を続けて呼ぶと、1回目が時間のかかる処理の途中のあいだに、2回目が `transient`／`ticket_locked`（`operations.ts` 1119行など）で先に記録されうる。
- 台帳の列だけでは、この入れ替わりを確実に見分けられないので、定義は締めない。
- 最初の行が拒否なら、定義のとおり「不合格」と記録する。そのうえで、その行が `ticket_locked` で、同じ組に後の `accepted` の行がある場合は「順序の入れ替わりの疑い」を並べて表示する。扱いは監督が決める。

残る限界：ハブに届かなかった誤り（CLI の側で呼出しを組み立てられなかったもの）は、J-07a では拾えない（4.5.3 と Q5）。

#### 4.5.3 控えた出力を検収担当が読む（J-07b。所見）

J-07 の合否は J-07a だけで決める（Q5）。控えた起動ごとの出力（4.5.4）は、**検収担当** が読み、気づいた点を所見（J-07b）として記録する。所見は合否に数えない。3本目のスクリプトは、出力を控えに写すところまでを行い、監督には問わない。

| 記録 | 置く場所 | 書く人 | 値 |
|---|---|---|---|
| J-07a | 結果ファイル（3本目） | スクリプト | 4.5.2 と、4.5 の判定の優先による |
| J-07 | 結果ファイル（3本目） | スクリプト | J-07a と同じ |
| J-07b の材料 | 結果ファイル（3本目） | スクリプト | 控えた起動ごとに、出力の有無、省略の行の有無、保存の失敗の有無（控えた `hub.log` の保存の失敗の行から出す。4.5.4）を並べる |
| J-07b（所見） | 検収の報告と、PR の本文 | 検収担当 | 下の決まりによる。合否に数えない |

所見の書き方（起動ごと）：
- 控えの出力そのものを読む。
- 道具の最初の呼出しの誤りの語り（未知の道具、引数の組立ての失敗、ハブに届かなかった呼出し、拒否を受けての出し直し）があれば、起動の番号と道具名を書く。
- 経過が出ていない（語りだけ、空）、欠けている、読めなかった起動は、その旨を書く。
- 所見で誤りの語りが見つかり、J-07a がそれを拾っていない場合（ハブに届かなかった誤り）、J-07 の合否は変えない。所見として監督に伝え、扱いは監督が決める。

検収担当への渡し方：
- 控えの場所（4.5.4）は、所有者（監督のユーザー）だけが読める。
- 統括担当は、検収担当を、統括と同じ監督のユーザーの環境で、書込みを禁じたサンドボックス（読取り専用）で起こし、控えの場所を読ませる。
- 検収担当がその場所を読めない環境の場合は、統括担当が、控えの出力だけを、所有者だけが読める一時フォルダーへ写して渡す。検収の後、その写しを消す。
- 検収担当が控えを読めるかは未確認である。製造の検収のときに確かめる。
- 出力には、秘密らしい字（トークン、鍵、合言葉）が混じりうる（#33 の伏せ字は、決まった文字列と決まった形だけを伏せる）。検収担当と統括担当は、報告にも PR の本文にも、出力の文を写さない。書くのは、起動の番号、道具名、誤りの有無、拒否の区分だけにする。

#### 4.5.4 途中で止まったときと、証拠の控え

いまの `m12-*` のふるまいを、実物で確かめた。
- 2本目が途中で止まると、3本目は判定に進まず止まる（`m12-3-check.ts` 296〜320行）。例外は、最後の段がハブの停止の未確認で止まった場合だけ。
- `--cleanup-only` は判定をしない（225行の注記）。
- 1本目の `--reset` は、結果ファイル・台帳・ハブのログ・`launch-output/` を消す（`m12-common.ts` 62〜80行、`m12-1-prepare.ts` 424行〜）。
- 3本目と `--cleanup-only` が出す片付けの最後の行は、試験用のリポジトリとハブの領域をまとめて消す（`m12-3-check.ts` 200〜211行 `cleanupItems`）。

足すもの：

- **止まったときの J-07。** 2本目が途中で止まっても、台帳があれば、3本目（通常の入口と `--cleanup-only` の両方）は J-07a だけを計算して結果ファイルに書く。台帳は読取り専用で開く。
  - 誤りが1件でもあれば、J-07 は「不合格」とする。
  - 誤りが無ければ「未検証」とする（通しが完走しておらず、覆いの要件を確かめきれないため）。
  - ほかの J の扱い（#33 の AC-F2。未実行のまま）は変えない。
- **証拠の控え。** 3本目は、判定（又は `--cleanup-only` での J-07a の計算）の後、片付けの行を出す前に、控えの場所へ写す。
  - 写すもの：
    - 結果ファイル。
    - 台帳（`node:sqlite` の読取り専用の接続から `VACUUM INTO` で写す）。
    - `launch-output/` の中身。
    - `hub.log`。保存の失敗の知らせは `hub.log` にだけ出る（`src/hubgit/launch-output.ts` 263行。書込みの途中で失敗した出力は、省略の行の無い部分的な `.log` として残りうる）。
  - スクリプトは、控えた `hub.log` から保存の失敗の行を探し、起動ごとの「保存の失敗の有無」を J-07b の材料の欄に出す。
  - 控えの場所：試験用の領域（ハブの領域、試験用のリポジトリ、作業の根）の **外**。監督のユーザーのホームの下の `.noraneko-verify/evidence/m12-<流した日時>/` とし、スクリプトがホームを実行時に求める（設計書にも出力の記録にも、ホームの名は書かない）。
  - 権限：フォルダーは 0700、ファイルは 0600。
  - 残ること：`--reset` は名前で限ったものだけを消し、片付けの行の `sudo rm -rf` もハブの領域・試験用のリポジトリ・写しだけを対象にするので、控えはどちらでも残る。消すのは、監督が要らないと決めたときに、監督が手で消す。
  - 写した場所は、ホームを `~` と書いた形で1行表示する。
- **通しが1回でも控えを残す理由。** ①J-07b（所見）は、片付け（`--cleanup-only`、片付けの行、次の `--reset`）の後に検収担当が読むので、それまで出力を残す必要がある。②後で AGY（又は起こせなかった claude）を測る通しを流すとき、前の通しの証拠が消えないようにする。

#### 4.5.5 未知の道具名の記録（Q4）

ハブに届いた誤りをすべて J-07a で拾うため、未知の道具名の呼出しも台帳に記録する。
- 場所：`src/hub/mcp.ts` 106〜109行。未知の道具名の `McpError` を投げる直前に、`operation_log` へ1行を書く。値は次のとおり。
  - `caller_kind`・`caller_ref`：呼出し元の値。`resolveCaller()` は102行で既に呼んでいる。
  - `operation`：渡された道具名を64字で切ったもの。
  - `target`：起動の記録。今と同じ形。
  - `result`：`rejected`。
  - `reject_category`：`invalid_input`。
  - `detail`：`{"condition":"unknown_tool"}`。
- 変えないもの：
  - 応答。今までどおり JSON-RPC の誤り（`InvalidParams`）を投げ、エンベロープは返さない。
  - 検証の順序、拒否の区分と条件。
  - `operation_log` の列と CHECK 制約。`operation` は TEXT で CHECK が無い。`result` の `rejected` と区分の `invalid_input` は、今の制約（`src/contracts/ledger-schema.ts` 389〜399行、`src/contracts/rejection.ts` 4〜19行）の中にある。
  - 記録に失敗しても、応答を変えない（今の `logEarlyReject` と同じく、例外を受け止める）。
- 監督の決定（Q4）。J-07 を台帳だけで判定する（Q5）ので、ハブに届いた未知の道具名の誤りを台帳で拾うために要る。手間は1か所と試験1つで小さい。

**残る限界：** ハブに届かなかった誤りは、台帳に残らず、J-07 では拾えない。出力に出ていれば、検収担当の所見に残るだけである。

## 5. 道具ごとの見せ方

凡例：「統」は統括、「設」「製」「検」は作業の起動の担当、「回」は回答の起動の担当（役割は問わない）。「今と同じ形」は、`*Shape` から作る今の形。説明文は文面の案で、製造はこのまま使う（言い回しの微修正は可。項目名と必須の書き方は変えない）。

### 5.1 一覧

| 道具 | 見せる相手 | 見せる形 | 今との違い |
|---|---|---|---|
| register | 設・製・検 | 今と同じ形 | 説明文だけ |
| claim_contract | 設・製・検 | 今と同じ形 | 説明文だけ |
| submit_deliverable | 設 | `design` を **必須**にした形 | 形と説明文 |
| submit_deliverable | 製 | `design` を **外した**形 | 形と説明文 |
| submit_verdict | 検 | 今と同じ平たい形。項目ごとに `description` | 説明文（道具と項目） |
| post_message | 統 | `work_no` を必須にした形。`kind` は `order`・`question`・`answer` | 形と説明文 |
| post_message | 設・製・検 | `work_no` を外した形。`kind` は `postKindsByRole` の役割の3種 | 形と説明文 |
| post_message | 回 | `work_no` を外し、`kind` は `answer` だけ | 形と説明文 |
| get_board | 統 | `scope` は `tickets`・`thread`。`project`・`work_no`・`after_post_id`・`limit`（平たい形。分岐ごとの項目は説明文に書く） | 形（`my_queue` を外す）と説明文 |
| get_board | 設・製・検・回 | `scope` は `thread`・`my_queue`。`after_post_id`・`limit` だけ | 形と説明文 |
| post_contract、propose_roster、decide_return、submit_approval_request、declare_mergeable、wait_for_event | 統 | 今と同じ形 | 説明文だけ |

補足：

- 統括の `post_message` で `work_no` を必須に見せるのは、統括が省くと `work_no_required` で拒否されるため（4.1 の (a) の範囲の中）。統括の `get_board` から `my_queue` を外すのは、`GetBoardOrchestratorInput` に `my_queue` が無いため。
- 担当の `post_message` の `kind` を役割で絞るのは、`post_kind_forbidden` を一覧の段階で避けるため。今日は誤りが出ていないので効き目は小さいが、手間も小さい（列挙を引くだけ）。
- `limit` の `.default(100)` は、今と同じく `required` に入れない。

### 5.2 説明文の案

| 道具・相手 | 説明文（`description`） |
|---|---|
| register（設・製・検） | 起動の最初に1回呼び、この起動の役割・作業番号・作業クローンを受け取ります。`display_name` は必須です。 |
| claim_contract（設・製・検） | `register` の後に1回呼び、発注を引き受けます。入力は `idempotency_key` だけです。 |
| submit_deliverable（設） | 設計の納品です。必須は次の4つです。`idempotency_key`。`target_commit`（作業ブランチの先頭のコミット、40桁）。`report`（`summary`・`refs`・`verification_done`・`not_verified`・`subagents_used` の5項目すべて）。`design`（`doc_path` は必須、`questions_path` は任意。どちらも作業クローンの中の相対パス）。受理されると、この起動の識別子は失効します。 |
| submit_deliverable（製） | 製造の納品です。必須は次の3つです。`idempotency_key`。`target_commit`（作業ブランチの先頭のコミット、40桁）。`report`（`summary`・`refs`・`verification_done`・`not_verified`・`subagents_used` の5項目すべて）。`design` は渡さないでください。受理されると、この起動の識別子は失効します。 |
| submit_verdict（検） | 検収の判定です。`idempotency_key` と `verdict` は共通で必須です。`verdict` が `pass` のときは、`target_commit`（判定した対象のコミット、40桁）と `summary`（500字以内）を渡し、`findings` と `proposed_return` は渡さないでください。`fail` のときは、`findings`（`title`（200字以内）と `detail`（500字以内）を持つ1〜50件の配列）と `proposed_return`（`building` か `designing`）を渡し、`target_commit` と `summary` は渡さないでください。受理されると、この起動の識別子は失効します。 |
| submit_verdict の項目（`description`） | `target_commit`：「pass のとき必須。fail のときは渡さない」。`summary`：「pass のとき必須。fail のときは渡さない」。`findings`：「fail のとき必須（1〜50件）。pass のときは渡さない」。`proposed_return`：「fail のとき必須。pass のときは渡さない」 |
| post_message（統） | 盤面に投稿します。`idempotency_key`、`work_no`、`kind`（`order`・`question`・`answer`）、`summary`（500字以内）が必須です。`refs` は任意です。担当の質問に答えるときは、`kind` を `answer` にし、`reply_to_post_id` に質問の `post_id` を入れてください。`reply_to_post_id` は `kind` が `answer` のときだけ渡し、ほかの種類では渡さないでください。 |
| post_message（設・製・検） | 自分のチケットの盤面に投稿します。`idempotency_key`、`kind`（この役割で使える種類）、`summary`（500字以内）が必須です。作業番号は渡しません（ハブが起動から決めます）。質問に答えるときは、`kind` を `answer` にし、`reply_to_post_id` に質問の `post_id` を入れてください。`reply_to_post_id` は `kind` が `answer` のときだけ渡し、ほかの種類では渡さないでください。 |
| post_message（回） | 質問への回答を投稿します。`idempotency_key`、`kind`（`answer` だけ）、`summary`（500字以内）が必須です。`reply_to_post_id` に、答える質問の `post_id`（依頼票の `hub.questions` にあります）を入れてください（省くと、自分の質問を除いた未回答の質問が複数あるときは拒否されます）。作業番号は渡しません。 |
| get_board（統） | 盤面を読みます。`scope` が `tickets` のときは、チケットの一覧を返します。渡せるのは `project`（任意。絞込み）だけです。`scope` が `thread` のときは、そのチケットの投稿を返します。`work_no` が必須で、`after_post_id`（この投稿より後から）と `limit`（既定100、最大200）を任意で渡せます。`project` は渡しません。 |
| get_board（設・製・検・回） | 自分のチケットの盤面を読みます。`scope` は `thread`（自分のチケットの投稿）か `my_queue`（自分宛ての投稿）です。作業番号やプロジェクトは渡しません（ハブが起動から決めます）。`after_post_id`（この投稿より後から）と `limit`（既定100、最大200）を任意で渡せます。 |
| post_contract（統） | チケットを起票します。`idempotency_key`、`project`、`requirement`、`acceptance`（1件以上）が必須です。 |
| propose_roster（統） | 編成を出します。`idempotency_key`、`work_no`、`slots` が必須です。`slots` には、`design`・`build`・`accept` の3相を1件ずつ、それぞれ `phase`・`cli`・`model` を付けて入れます。 |
| decide_return（統） | 不合格の判定を受けて、戻し先を決めます。`idempotency_key`、`work_no`、`return_to`（`building` か `designing`）が必須です。 |
| submit_approval_request（統） | 設計承認を依頼します。必須は次の7つです。`idempotency_key`、`work_no`、`design_commit`（設計の納品コミット、40桁）、`design_doc_path`、`key_points`、`open_questions`、`deferred_points`。 |
| declare_mergeable（統） | マージ可能を宣言します。`idempotency_key`、`work_no`、`target_commit`（40桁）が必須です。 |
| wait_for_event（統） | 盤面の新しい投稿を待ちます。宛先では絞りません。初回は `after_event_id` を省くか0にし、2回目からは前の応答の `last_event_id` を渡してください。`work_no` を渡すと、そのチケットの投稿に絞ります。 |

説明文は利用者に見える文なので、秘密（トークン、合言葉、パス）を含めない。

## 6. Issue の「できたと言える条件」との対応

| 条件（Issue の原文） | 満たし方 | 受け入れ条件 |
|---|---|---|
| 「担当の起動識別子で道具の一覧を取ると、その役割の形だけが返る。統括用の入力の形は含まれない。」 | 4.1・5節。担当の一覧の `get_board` に `project`・`work_no`・`tickets` が無く、`post_message` に `work_no` が無い | AC-A1〜A4 |
| 「役割に合わない入力は、今までどおり拒否される（守りは、見せ方ではなくハブの検証に置いたまま）。」 | 4.3。`tools/call` と、検証に使う定義を変えない | AC-A6、A7 |
| 「実機の通しで、4つの CLI の担当が、道具の最初の呼出しを誤らない（段階1では Copilot が2回とも誤った）。誤った場合は、記録して不合格とし、扱いは監督が決める。」 | 4.5。合否の基準にする。判定は J-07（J-07a。台帳に残る範囲。監督の決定） | AC-J0〜J3 |

「4つの CLI」は、文面どおり claude・codex・copilot・agy の4つとする。監督の決定（9節の Q2）により、今回の通しは1回で claude・codex・copilot の3つを測り、AGY は後で測る。AGY を測るまで、条件3は AGY の分が未達であり、AC-J3 は合格にしない（AGY の分を「未検証」と記録する）。

**条件3は、台帳に残る範囲で判定する（監督の決定。9節の Q5。出所は変更履歴の版1.0 の監督の言葉）。** Issue の条件の原文は変えない。拾えないもの（ハブに届かなかった誤り。出力に出れば検収担当の所見に残る）は、限界として残す。

## 7. 受け入れ条件

### 7.1 自動（検収担当が流す）

検収の環境では待受けが禁じられていることがあるので、#33 の 8.1 と同じく分ける。
- AC-A1〜A8 の試験は、`test/hub/fakes.ts` 594行の `connectInMemoryMcp`（MCP の Server をメモリ内でつなぐ。待受けなし）で書き、新しいファイル `test/hub/tool-shapes.test.ts` と、既存の `test/hub/answer-prompt.test.ts` に置く。
- AC-A9・A10 の試験は、新しいファイル `test/hubgit/first-call.test.ts` に置く。台帳はメモリ内の SQLite（`:memory:`）で作り、待受けを使わない。
- 証拠の控え（AC-A10）の試験は一時ディレクトリへの書込みが要る。書込みが禁じられた環境では、その試験だけを「未検証」と記録し、統括の環境で流した出力を証拠にする（測定担当方式。`docs/standards/work-standard.md` 4節）。
- 既存の `test/hubgit/verify-m12.test.ts` は待ち受ける試験を含む（`listenOnFreePort`）ので、AC-0b には入れず、AC-0c で扱う。

| 番号 | 確かめること | 合格の条件 |
|---|---|---|
| AC-0a | 型検査と lint | `npm run check` の型検査と lint の段を単独で流し、終了コード0 |
| AC-0b | 対象の試験 | `test/hub/tool-shapes.test.ts`、`test/hub/answer-prompt.test.ts`、`test/hubgit/first-call.test.ts` を `node --test --test-timeout=120000 <ファイル>` で流し、失敗0。このうち一時ディレクトリへの書込みが要る試験（既存の `answer-prompt.test.ts` の一部、AC-A10 の③）は、書込みが禁じられた環境では、その試験の名前を記録して「未検証」とし、統括の環境で流した出力を証拠にする（測定担当方式） |
| AC-0c | 全体 | `npm run check` が終了コード0。待受けが禁じられて流せない環境では「未検証」と記録し、合格に数えない。その場合は、統括の環境で流した出力を証拠にする（測定担当方式） |
| AC-A1 | 担当の `get_board` | 設計・製造・検収の作業の起動、と回答の起動で `tools/list` を取る。`get_board` の `inputSchema.properties` の名前の集合がちょうど `{scope, after_post_id, limit}`、`scope` の列挙がちょうど `[thread, my_queue]`、`required` の集合がちょうど `{scope}`。`project`・`work_no`・`tickets` の文字列が、その道具の `inputSchema` のどこにも無い |
| AC-A2 | 担当のほかの道具 | 担当の一覧の `post_message` の `properties` に `work_no` が無い。担当の `post_message` の `required` の集合がちょうど `{idempotency_key, kind, summary}`。製造の `submit_deliverable` に `design` が無く `required` がちょうど `{idempotency_key, target_commit, report}`、設計では `required` がちょうど `{idempotency_key, target_commit, report, design}`。回答の起動の `post_message` の `kind` の列挙がちょうど `[answer]`。作業の起動では、`postKindsByRole` の役割の列挙と等しい |
| AC-A3 | 道具名の集合と統括の一覧 | 一覧の道具名の集合が、次とちょうど等しい。統括：8本（3.1 の名前）。設計・製造：各5本（`register`・`claim_contract`・`submit_deliverable`・`post_message`・`get_board`）。検収：5本（`submit_deliverable` の代わりに `submit_verdict`）。回答の起動：`get_board`・`post_message` の2本（設計・製造・検収のどの役割でも）。あわせて、統括の `get_board` の `scope` がちょうど `[tickets, thread]`、統括の `post_message` の `required` の集合がちょうど `{idempotency_key, work_no, kind, summary}`、統括の `get_board` の `required` がちょうど `{scope}`。統括の残り6本の `inputSchema` は、版0.1 の時点（`640ed7c`）の形と等しい |
| AC-A4 | 説明文 | 各相手に見える道具すべてで、`description` が 5.2 の文と一致する（試験に文を持つ）。道具名だけの説明が残っていない。`submit_verdict` の説明に、`pass`・`fail`・`target_commit`・`summary`・`findings`・`proposed_return` が含まれる |
| AC-A5 | 見せる形の約束（4.1） | (a) 区分・道具ごとに、見せる形の `properties` の名前が、その相手の検証の型（`input`、又は `inputsByRole` の該当の型）のいずれかの分岐の項目名に含まれる。列挙値が、その相手に許される値（検証の型の列挙、`postKindsByRole`、回答の起動の `answer`）に含まれる。(b) 5.2 の説明文のとおりに作った分岐ごとの代表の入力が、検証の型を通る。代表の入力は、分岐ごとに「その分岐で説明文が必須とする項目だけ」と「それに、その分岐で渡せる任意の項目をすべて足したもの」の2つ。値は試験に固定で持つ（作業番号・コミットは試験の台帳の有効な値、文字列は1字以上で上限以内）。`submit_verdict` は pass・fail、統括の `get_board` は tickets・thread、担当の `get_board` は thread・my_queue、の各分岐 |
| AC-A6 | 拒否は今までどおり | `tools/call` に直接送った次の入力が、それぞれ今と同じ区分・条件で拒否され、`operation_log` に拒否の行が1行残る。①設計の作業の起動から `get_board` に `{scope:"thread", work_no:<そのチケットの有効な作業番号>}` → `forbidden`／`orchestrator_scope_forbidden`。②同じ起動から `{scope:"tickets"}` → 同じ。③同じ起動から `post_message` に `{idempotency_key, work_no:<同じ有効な作業番号>, kind:"question", summary:"q"}` → `forbidden`／`work_no_forbidden`。④製造の作業の起動（製造の状態）から `submit_deliverable` に、有効な `target_commit`・5項目の `report` と `design:{doc_path:"docs/a.md"}` → `invalid_input`／`unexpected_design_meta`。⑤検収の作業の起動から `submit_verdict` に `{idempotency_key, verdict:"pass", target_commit:<有効>, summary:"s", findings:[{title:"t", detail:"d"}]}` → `invalid_input`／`invalid_arguments`。⑥製造の作業の起動から `submit_verdict` に⑤の pass の入力から `findings` を除いたもの → `forbidden`／`role_forbidden`。⑦役割が設計の回答の起動から `submit_deliverable` に④の入力から `design` を除き `design:{doc_path:"docs/a.md"}` を足したもの → `forbidden`／`answer_only_launch`。⑧未知の道具名 `no_such_tool` → JSON-RPC の誤り（`InvalidParams`）が今までどおり返り、`operation_log` に 4.5.5 の行が1行残る |
| AC-A7 | 検証を変えていない | PR の差分で、次に変更が無い（検収がコードで確かめる）。`src/hub/mcp.ts` の `CallToolRequestSchema` の処理。`src/hub/operations.ts`。`src/contracts/mcp-tools.ts` の `toolRoles`、`mcpTools` の各要素の `roles`・`input`・`inputsByRole`・`hubOutput`、それらが参照する検証の zod 型（`*Input`、`GetBoard*Input`、`SubmitVerdict*Input`）。ただし `mcp.ts` の `CallToolRequestSchema` の処理には、未知の道具名の記録（4.5.5）の1か所だけを足してよい。その差分は、記録の呼出しと、その例外の受け止めだけで、投げる誤り・検証の順序・拒否の区分と条件を変えない。ほかに足してよいのは、見せる形と説明文の新しい定義と、`tools/list` の処理だけ |
| AC-A8 | 回答の起動の指示文 | `ANSWER_TASK_INSTRUCTION` と `buildAnswerPrompt(…)` の両方が、`get_board` の箇所で `work_no` と `project` の両方を渡さない旨を含む（文字列 `work_no` と `project` を含む）。#33 の AC-A1・A5 の試験が引き続き通る。作業の起動の引数の文は版0.1 の時点と同じ（#33 の AC-A3 が引き続き通る） |
| AC-A9 | 判定 J-07a の関数 | メモリ内の台帳に `launches` と `operation_log` の行を置き、判定の関数が 4.5.2 の定義どおりに返す。①誤り0で覆いの要件を満たせば合格。②組の最初の行が拒否なら、区分によらず不合格とし、その行の起動・道具・区分・条件を返す。③2行目以降の拒否は数えない。④`in_progress` の行は除く。⑤誤りが無く、充てた CLI に行が無い、又は目的が `answer` の起動に行が無ければ、未検証。誤りと欠けが両方あれば不合格（4.5 の判定の優先）。⑥未知の道具名の行（4.5.5）を、ほかの道具と同じく組として数える。⑦最初の行が `ticket_locked` で、同じ組に後の `accepted` がある場合に、不合格のまま「順序の入れ替わりの疑い」を表示する。⑧結果の表示に、ハブに届かない誤りは拾えない旨の注記が出る |
| AC-A10 | J-07 の組立てと控え | ①結果ファイルの J-07 が、J-07a の判定と同じ値になる。②2本目が止まった結果ファイルで、J-07a の誤りがあれば J-07 は不合格、無ければ未検証。ほかの J は未実行のまま。③控えの関数が、一時ディレクトリの写しの領域（ホームの代わりの一時フォルダーを渡す）に、結果ファイル・台帳・`launch-output/`・`hub.log` を写し、その後の `--reset` 相当の消去で控えが残る。④結果ファイルの J-07b の材料の欄に、起動ごとの出力の有無・省略の行の有無・保存の失敗の有無が並ぶ。保存の失敗の有無は、控えた `hub.log` に保存の失敗の行を置いた試験で「あり」になる。⑤`--check-login` が、結果ファイルを作らず、4.5.1 の1行（`sudo ` で始まり、実行ファイルを単一引用符で囲む）を出して終了コード0。実行ファイルのパスに単一引用符があれば、行を出さず終了コード1。⑥控えの場所が、`m12Layout(<根>)` の `hubHome`・`testRepo`・`testMirror`・作業の根のどれの下にも無く、`cleanupItems(m12Layout(<根>), …)` のどの行の対象にも、`--reset` の消す対象にも入っていない。控えには `hub.log` が含まれる |

### 7.2 実機（監督がスクリプトを流す。検収担当は記録で合否を付け、控えの出力を読んで所見を書く）

実機は、Issue #40 の直しと併せて後で1回で流す（2節）。製造の PR では AC-J0〜J3 を「未検証」と書く。

| 番号 | 確かめること | 合格の条件 |
|---|---|---|
| AC-J0 | 受注者が claude を起こせるか | 通しの準備の前に、1本目の `--check-login` が出す行で `claude_start_exit=0`（2回目までに）。0でなければ「claude を起こせなかった」と記録し、4.5.1 の代わりの編成で流す。claude の分は「未検証」（AC-J3 に響く） |
| AC-J1 | 通し（1回） | `m12-*` を 4.5.1 の編成で流す。3本目で J-07a が合格、J-04（設計担当の回答の起動と回答。代わりの編成では codex）が合格。結果ファイルの J-07（＝J-07a）が合格 |
| AC-J2 | 控えの出力の所見（J-07b） | 検収担当が、AC-J1 の控え（4.5.4）の出力を 4.5.3 の書き方で起動ごとに読み、所見を検収の報告と PR の本文に記録している（所見は合否に数えない。J-07 の合否は AC-J1 の J-07a による） |
| AC-J3 | 4つの CLI を覆う | AC-J1 の J-07a の表で、claude・codex・copilot がそれぞれ少なくとも1つの起動で担当になり、J-07 の対象に入っている。AGY は今回測らないので、AGY の分は「未検証」と記録し、AC-J3 は合格にしない（条件3の未達の分として残す。枠に余裕のあるときに AGY を充てた通しで測る）。AC-J0 で代わりの編成にした場合は、claude の分も「未検証」とする。後で AGY（又は claude）を測る通しを足したとき、AC-J3 を合格にできるのは、同じ Issue 17 の製造の版（同じコミット）のハブで流した通しどうしで、合わせた J-07a の表に4つの CLI がそろい、どの通しの J-07（J-07a）も合格のときだけ。どれかが不合格又は未検証なら、AC-J3 は合格にしない |

- 誤りが出たら「不合格」と記録し、直しを足すか見送るかは監督が決める（`docs/standards/work-standard.md` 4節）。
- 後で AGY を測る通しでも、同じ J-07 と控えを使う（4.5.4）。

## 8. 変更するファイル

### 8.1 一覧

| 区分 | ファイル | 内容 | 前の Issue との重なり（`git log` で確かめた） |
|---|---|---|---|
| 変更 | `src/contracts/mcp-tools.ts` | 見せる形と説明文の新しい定義（4.1・5節）。検証に使う定義は変えない | #16（`f47fa48`）。#28・#33 は触っていない |
| 変更 | `src/hub/mcp.ts` | `tools/list` の `description`・`inputSchema` の作り方だけ | #16（`defd335`）。#28・#33 は触っていない |
| 変更 | `src/hub/jobs.ts` | `ANSWER_TASK_INSTRUCTION` の1文 | #28（`df59ee0`）、#33（`34719d8`、`ad776e8`） |
| 変更 | `src/hub/main.ts` | `buildAnswerPrompt` の1文 | #33（`34719d8`、`ad776e8`） |
| 変更 | `src/hub/mcp.ts`（再掲） | 未知の道具名の記録の1か所（4.5.5） | 同上 |
| 変更 | `src/hubgit/verify/m12-1-prepare.ts`（と `m12-common.ts` の引数の解き方） | `--check-login` の入口（4.5.1） | #33（`fada493`、`0970a50`）、#30（`0077a91`、`de59116`） |
| 新規 | `src/hubgit/verify/first-call.ts` | J-07a の判定の関数（純関数。台帳の接続を受け取る） | ― |
| 変更 | `src/hubgit/verify/m12-3-check.ts`、`src/hubgit/verify/m12-common.ts` | J-07 の組立て（J-07a のまま）・J-07b の材料の欄・止まったときの J-07a・証拠の控え・claude のログインの確かめの行。`--reset` の消す対象は名前で限っているので、`evidence/` を足さない | #33（`a31b505`、`fada493`、`0970a50`）、#30（`0077a91`、`de59116`）、#16 の直し（`63886cf`、`551d4bf`、`e4fbf90`）。#28 の `m28-*` は変えない |
| 変更 | `test/hub/answer-prompt.test.ts` | AC-A8 | #33（`34719d8`） |
| 新規 | `test/hub/tool-shapes.test.ts` | AC-A1〜A7 | ― |
| 新規 | `test/hubgit/first-call.test.ts` | AC-A9・A10 | ― |

`m12-*` を使う #16・#28 の通しは済んだ（2節）。

### 8.2 変えないもの

- 製造の PR で変えないもの：`src/hub/operations.ts`、`src/hub/auth.ts`、`src/contracts/domain.ts`、`src/contracts/common.ts`、`m28-*`、`m33-answer-live.ts`、要件定義書。
- 基本設計書：今回の製造の PR では変えない。Q3 の決定（実機の合格の後に改める）により、10節の改めは、実機（AC-J0〜J3）の後の PR で行う。

## 9. 監督の決定

出所：変更履歴の版1.0 の監督の言葉（「はい、その内容で承認」）。何への答えかと読みも、そこに書く。

| 番号 | 事項 | 決まったこと |
|---|---|---|
| Q1 | JSON Schema の出し方（4.2） | A（平たい形と説明文）。B（`oneOf`）は採らない |
| Q2 | 実機の通しの編成（4.5.1、6節） | 通しは1回。設計 claude、製造 codex、検収 copilot（Gemini）。AGY は今回測らず、AC-J3 の AGY の分は「未検証」として残す |
| Q3 | 基本設計書の改め方（10節） | 実機の合格の後に改める。今回の製造の PR では改めない。DD-53 の【確定】への格上げは、AC-J0〜J3 の合格の後に別に判断する |
| Q4 | 未知の道具名を台帳に記録するか（4.5.5） | 記録する。記録だけで、応答・検証は変えない |
| Q5 | 道具の呼出しの経過が出力に出ない CLI の起動の J-07（4.5.3） | ①台帳だけで判定する（設計書が推した②未検証ではない）。J-07 は J-07a（未知の道具名の記録を含む台帳）だけで決める。条件3は、台帳に残る範囲で判定する。J-07b は検収担当の所見とし、合否に数えない |

## 10. 基本設計書・要件定義書との関係

本文は、基本設計書を書き換えない前提で書いた。DD-53（表D11-4、2068行）は【設計案】のままとする。要件定義書の改訂は要らない（道具の名前・利用者・入力の意味を変えないため）。

改めの案を次に示す。Q3 の決定により、実機（AC-J0〜J3）の合格の後の PR で行う。今回の製造の PR では改めない。

| 箇所 | いまの文面（要旨。原文は基本設計書） | 改める案 | 理由 |
|---|---|---|---|
| 表D11-4 の DD-53（2068行）の内容の列 | `get_board` を役割で分け、`submit_verdict` は説明文に分岐ごとの項目を書く | 末尾に次を足す。「ほかの道具も、役割と起動の目的（作業・回答）で、要らない入力を一覧に見せない（`submit_deliverable` の `design`、`post_message` の `work_no` と種類）。見せる項目と列挙値は、その相手に許される範囲を超えない。検証は `tools/call` に置く。見える道具すべてに説明文を付ける。Issue 17 で作った」。印は【設計案】のまま | Issue 17 で範囲を広げたことを残す |
| 同じ行の印 | 【設計案】 | AC-J0〜J3 の合格の後に【確定】へ上げるかを、監督が判断する（この設計書では上げない） | 実機で効き目を測ってから決めるため |
| 6.2.3 の注記（1086行） | 「担当に見せる入力の形の作り分けは DD-53」 | 「担当に見せる入力の形と説明文の作り分けは DD-53（Issue 17）」 | 説明文を足したことへの参照 |
| 11.2 の末尾（1989行） | 不合格のまま残した項目と、直しを次の段階へ回した旨 | 本文は変えない。版の履歴に「Issue 17 で直しを入れ、実機の結果は Issue 17 の記録による」と足す | 段階1の記録は記録として残す |

表D6-2（1088行〜）の「主な入力」の列は改めない。役割で見せ方を変えても、入力の意味は同じなので。

## 11. 判断を先送りにした点

- `submit_verdict` を `oneOf` で出すか（Q1 の B）。AC-J1・J2 で、検収の最初の `submit_verdict` が誤ったときに考える。
- 作業の起動の引数の文（`buildWorkerPrompt`）に、`get_board` の注意を足すか。AC-J1・J2 で作業の起動の誤りが残ったときに考える（#33 の AC-A3 を改めることになる）。
- 版0.3 の再レビューの指摘のうち、見送ったものは無い（変更履歴の版0.4）。
- AGY を充てた通し（AC-J3 の未達の分）。枠に余裕のあるときに流す。

## 12. 次へ回すもの

- 起動4（copilot 経由の Gemini）で、依頼票 `brief.json` を読めなかったという語り。道具の形の問題ではないので Issue 17 の範囲外。Issue #40 になった。実機の通しは #40 の直しと併せて流す（2節）。
- 小さな実機の確かめ（4.5 の案B。`m33-answer-live.ts` に倣うもの）。AC-J1・J2 で誤りが出て、切り分けが要るときに足す。
- `m28-*` の通しに J-07 を入れるか。必要になったときに考える。

## 変更履歴

| 版 | 日付 | 内容 |
|---|---|---|
| 0.1 | 2026-12-11 | 初版 |
| 0.2 | 2026-12-11 | 独立レビュー（1本）の指摘18件を反映した。指摘の番号との対応は次のとおり。1：J-07 を J-07a（台帳）と J-07b（出力を人が見る）に分け、未検証を合格に数えないようにした。未知の道具名の記録の案と、出力の保存の限界を書いた（4.5.2〜4.5.3、Q4）。2：`in_progress` の除外と、`id` の順の限界（4.5.2）。3：止まったときの J-07 と、証拠の控え（4.5.4、AC-A10）。4・5：「狭いか等しい」を、4.1 の約束 (a)(b) に改めた。AC-A5 と、統括の `get_board` の説明文を直した。6：役割ごとの道具の数（3.1、AC-A3）。7：AGY を測らない場合は AC-J3 を合格にしない（6節、AC-J3、Q2）。8：2回目の編成に `--vendor build=google` を添え、純関数で確かめた（4.5.1）。9：回答の起動の覆いを J-07a の要件と AC-J1・J2（J-04）に入れた。10：AC-A6 の入力と役割を一意にし、AC-A7 に検証の定義を足した。11：`post_message` の説明文に、`reply_to_post_id` の扱いを足した（3.1、5.2）。12：`wait_for_event` の説明文（5.2）。13：試験のファイルの置き場所と AC-0b（7.1）。14：AC-A8 に `project` を足した。15：8.2 と Q3 の関係を明記。16：再開の後の依頼票の記述（3.1、4.4）。17：節の参照を直した。18：8.1 の重なりのコミットを確かめ直した（#28 の `df59ee0` を足した） |
| 0.3 | 2026-12-11 | 監督の答えを受けて直した。監督の言葉（原文）：「提案通り修正してください。設計承認は帰宅後溜まっているテストが終わってからとします。」。何への答えか：首席統括担当が、Q1〜Q4 と推す案、首席の見立て、変えたい点3つ（通しは1回で3つの CLI、出力を読むのは検収担当、再レビューを1回）を示し、「上の3点を条件に、Q1・Q3・Q4 は推す案のとおりで、#17 の設計を承認しますか？」と尋ねたことへの答え。読み（引用とは別）：3点を設計書に入れる。設計承認そのものと、Q1・Q3・Q4 の採否は、監督が実機の確認（#16 の3本目、#28 の通し）を終えた後に改めて出る。状態は設計案（承認待ち）のまま。直したこと：①通しを1回にし、編成を `design=claude:default,build=codex:default,accept=copilot:GeminiAPI/gemini-4-neon` とした（純関数で確かめた）。AGY は後で測り、AC-J3 は AGY の分を未検証として合格にしない。覆う組の表、受注者の claude のログインの確かめの行（案）、ログインできないときの代わりの編成、控えを残す理由を書き直した（4.5.1、4.5.4、6節、AC-J0〜J3、Q2、11節）。②J-07b を、監督への問いから、検収担当が控えの出力そのものを読む形に改めた。結果ファイルの状態と検収の記録の分け方、欠けた出力は未検証とすること、検収担当への渡し方と秘密を写さない決まりを書いた（4.5、4.5.3、AC-A10、7.2、8.1、Q4）。③再レビュー：版0.3 を Codex GPT Sol に1回だけ再レビューさせる予定（未実施） |
| 0.4 | 2026-12-11 | 版0.3 の再レビュー（Codex GPT Sol。1回で打ち切り）の指摘を反映した。版0.4 は再レビューを受けていない。状態は設計案（承認待ち）のまま。指摘の番号との対応は次のとおり。1：未知の道具名を台帳に記録する案に改めた（4.5.5、Q4、AC-A6⑧、AC-A7）。J-07b の合格を、経過が出て誤りが無い出力に限った。経過の出ない起動の扱いを Q5 に立てた（4.5.3）。2：控えの場所を、片付けで消える試験用の領域の外（監督のホームの下）に移した（4.5.4、AC-A10⑥）。3：控えに `hub.log` を含め、保存の失敗の有無を出す（4.5.4、AC-A10④）。4：判定の優先（不合格、未検証、合格の順）を一意にした（4.5、AC-A9⑤、AC-A10①）。5：ログインの確かめを、通しの準備の前に流す入口 `--check-login` にした。代わりの編成の手順と、J-04 の扱いを書いた（4.5.1、AC-J0・J1、AC-A10⑤）。6：順序の入れ替わりは定義を締めず、不合格として記録し、疑いを表示する。J-07b も最初の呼出しだけを見る（4.5.2、4.5.3、AC-A9⑦）。7：変更するファイルに `m12-1-prepare.ts` を足した。行は `sudo ` で始めて `showSudoBlock` の空行に乗せ、実行ファイルは単一引用符で囲む（4.5.1、8.1）。8：確かめの行と起動係の違いを書き、0以外を「claude を起こせなかった」と記録する（4.5.1）。9：AC-J3 の、通しを合わせる決まり。10：AC-A1〜A3 に `required` の照合を足し、AC-A5 の代表の入力を明確にした。11：説明文に上限（500字、200字、1〜50件）を足し、未回答の質問の数え方（自分の質問を除く）を実物どおりにした（3.1、5.2）。12：AC-A6③〜⑦の入力と区分・条件を一意にした。13：AC-0b に、書込みの要る試験の扱いを足した |
| 1.0 | 2026-12-11 | 監督の設計承認を受けて直した。監督の言葉（原文）：「はい、その内容で承認」。何への答えか：首席統括担当が、Q1〜Q5 と推す案、首席の見立て、進め方の案を示し、「Q1〜Q4 は推す案のとおり、Q5 は『台帳だけで判定する』として #17 の設計を承認し、#40 を並行で始めてよいですか？」と尋ねたことへの答え。読み（引用とは別）：Q1（平たい形と説明文）、Q2（通しは1回。設計 claude・製造 codex・検収 copilot の Gemini。AGY は未検証で残す）、Q3（製造の PR の中で、実機の合格の後に基本設計書を改める）、Q4（未知の道具名の呼出しを台帳に記録する）は推す案のとおり。Q5 は、設計書の推す案（②未検証）ではなく、①台帳だけで判定する。直したこと：J-07 の合否を J-07a だけにし、J-07b を検収担当の所見（合否に数えない）にした（4.5、4.5.3、4.5.4、4.5.5、6節、AC-A10、7.2、8.1）。9節を監督の決定に書き直した。実機の予定（#40 と併せて後で1回。製造の PR では AC-J0〜J3 は未検証）と、#16・#28 の通しが済んだことを書いた（2節、8.1）。基本設計書は今回の製造の PR では改めない（8.2、10節）。`brief.json` の件は #40 になった（12節）。Q5 の直しは再レビューを受けていない（首席の指示により、統括担当が差分で確かめる） |
