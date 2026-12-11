# Issue 33 設計書：回答の起動の指示文、CLI の出力の保存、試験の編成の切替え

【設計案】版0.1（2026-12-11）。監督の承認を受けていない。

## 1. 目的

1. 回答のための起動（`purpose = 'answer'`）で、CLI が実際に質問へ回答して終わるようにする（A）。
2. 起動係から届く CLI の標準出力・標準エラーを、上限と権限を決めてハブ側に残し、実機の切り分けで監督が同じ起動を手で流さずに済むようにする（B）。
3. `codex exec` の承認の方針の扱いを決める（C。確かめてから直す）。
4. 確認スクリプト（`m12-*`、`m28-*`）で、設計・製造・検収の CLI とモデルを、コードを書き換えずに選べるようにする（編成の切替え）。

監督の言葉（Issue #33 に引用されたもの。原文）：

- 「再試行しても答えないので、試験を中止します。」
- 「一時的に編成変更し、`NRKCopilotWorkers/gpt-6.2-sol`を使います。」

## 2. 範囲

範囲に入れるもの：`src/hub/main.ts`、`src/hub/jobs.ts`（`WorkerRuntime.buildArgs` の引数）、`src/hubgit/launcher-port.ts` と出力の保存、`src/hubgit/verify/`（`m12-*`、`m28-*`、共通部品）、それらの試験。

範囲外：

- 起動係（`src/launcher/`）。本設計では変えない（変える必要は見つかっていない）。
- `src/contracts/` の取決め。本設計では変えない（4.3 参照）。
- 実機の通しのやり直し（J-01〜J-06）そのもの。本設計は、そのための手順の形だけを決める（7.2）。
- 受注者の CLI の設定ファイルの中身を読むこと（認証情報を含みうるため）。

## 3. 分かっている事実（統括が台帳とコードで確かめたもの。設計担当はコードで再確認した）

- `src/hub/main.ts` の `buildWorkerPrompt(phase, briefPath)` は段階だけを見て、`-p`（Codex は `--` の後）に渡す文を作る。文は「register と claim_contract を行い……submit_deliverable で納品／submit_verdict で判定」である。
- `src/hub/jobs.ts` の依頼票の組立てでは、`purpose === 'answer'` のとき `hub.task` を `ANSWER_TASK_INSTRUCTION`（get_board と種類 answer の post_message だけを使い、納品・判定・コミットをしない）に差し替える。CLI の引数の文と、依頼票の文が食い違う。
- `WorkerRuntime.buildArgs` の引数に `purpose` がない（`src/hub/jobs.ts` 44行付近、`src/hub/main.ts` 389行付近）。
- 回答の起動の識別子は、`get_board` と種類 answer の `post_message` 以外を拒む（`src/hub/operations.ts` の `isAnswerOnlyLaunch`）。したがって、作業用の文に従って `register`・`claim_contract` を呼ぶと拒否される。
- `src/hubgit/launcher-port.ts`（280行付近）は stdout/stderr のフレーム（`data_b64`）を順序の検査だけして捨てる。
- 試験の編成は、`m12-common.ts` の `COPILOT_MODEL`、`m12ModelTable`、`buildOrchestratorInstructions`（436行付近）、`m12-1-prepare.ts` の `sudoLines` の `editConfig` に書き込まれている。`m28-*` は `m12ModelTable` を取り込み、`m28-common.ts` に同じ指示文を持つ。

## 4. 方式

### 4.1 A：起動の目的ごとの指示文

1. `WorkerRuntime.buildArgs` の引数に `purpose: 'work' | 'answer'` を足す。`jobs.ts` は起動の予約の `purpose`（省略時 `work`）をそのまま渡す。
2. `buildWorkerPrompt(phase, purpose, briefPath)` とし、`purpose === 'answer'` のときは段階によらず次の趣旨の文を返す（文面は製造で決めてよいが、次の要素を必ず含み、次の語を含まない）。
   - 含む：依頼票のパス、hub と external の区別、「質問に答えるためだけの起動」、`get_board`（`scope=thread`）、`post_message` の種類 `answer` と `reply_to_post_id`、「回答したら終了」。
   - 含まない：`register`、`claim_contract`、`submit_deliverable`、`submit_verdict`、「コミット」「納品」を行えという指示。
3. 作業用（`work`）の文は、いまの文を保つ。ただし、依頼票の `hub.task` と同じ道具名を指す（設計 → submit_deliverable、製造 → submit_deliverable、検収 → submit_verdict）ことを、試験で固定する。
4. 文の中身の正は1か所に置く：回答の文の要素（道具名の並び）を `jobs.ts` の `ANSWER_TASK_INSTRUCTION` と食い違わないよう、試験で「両方の文が同じ道具名を含み、禁止の道具名を含まない」ことを照合する。文そのものを共有化するかは製造に任せる。

### 4.2 ほかの目的・種別の指示文の点検（首席の要求2）

コードを読んで確かめた範囲の結果：

| 起動 | CLI の引数の文 | 依頼票の `hub.task` | 食い違い |
|---|---|---|---|
| 作業（初回） | 段階の文（register・claim_contract・納品／判定） | `PHASE_TASK_INSTRUCTIONS[phase]` | 道具名は一致。引数の文は register・claim_contract を指示、依頼票は指示しない（依頼票を読めば補える程度） |
| 作業（回答が付いた後の再起動） | 段階の文 | 先頭に「回答が付きました。読んでから続けて」 | 引数の文に、盤面を先に読めという指示がない。依頼票を読む指示はあるので致命ではない |
| 再開の判子の後の起動（Issue #28） | 段階の文 | 段階の文（再開を示す文はない） | 再開を示す種別はない。新しい作業クローンで起動され、未コミット差分は引き継がれない（`stamps.ts` の再開の要約）。引数の文に「前の作業の続きであること」「`claim_contract` が既に済んでいる場合の扱い」がない。`claim_contract` を再度呼んだときの振舞いは、本設計では確かめていない |
| 回答（`answer`） | 段階の文 | 回答の文 | **食い違う（本 Issue の A）** |

再開の後と、回答が付いた後の起動の文を直すかは、6 の D-2 として監督に上げる。直さない場合も、受け入れ条件 AC-A4 で現状の文を試験に固定する。

### 4.3 B：CLI の出力の保存

前提：出力には、鍵・トークン・合言葉が混じりうる（CLI が環境変数や設定を表示する、担当が誤って書き出す等）。伏せ字は完全にはできないので、権限と量と期間で守る。

- 置き場所：ハブの領域（既に 0700 を要求している）の下の `launch-output/`。フォルダーは 0700、ファイルは 0600、`O_CREAT|O_EXCL` で作る。名前は `<起動記録の id>.log`（作業番号や利用者名を名前に入れない）。
- 中身：フレームを届いた順に、`[stdout]`／`[stderr]` の印を付けて書く（base64 を復号した UTF-8。壊れた列は置換文字）。
- 量の上限：起動1回あたり、先頭 64 KiB と末尾 192 KiB（合計 256 KiB）を残し、間は「… N バイト省略 …」の1行にする。末尾を厚くするのは、落ちた理由が末尾に出るため。数値は 6 の D-3。
- 本数の上限：`launch-output/` の中は新しい順に 200 本までとし、超えた古いものを、新しい起動のファイルを閉じたときに消す。
- 伏せ字（最善の努力）：ハブが知っている秘密の文字列（その起動の MCP トークン、統括のトークン、合言葉、UI のクッキーの鍵）と完全一致する部分を `[伏せ字]` に替える。加えて、`Bearer <語>`、`sk-`・`ghp_`・`github_pat_`・`gho_` で始まる語を伏せる。完全一致の置換は、チャンクの境目をまたぐ場合に備え、秘密の最長の長さ−1 バイトを持ち越して処理する。
- ハブのログ（`hub.log`）には中身を書かず、「起動 <id> の出力：<相対パス>、<バイト数>、省略あり／なし」の1行だけを書く。
- 書き込みに失敗しても、起動の結果（終了コード、状態遷移）は変えない。失敗はハブのログに1行残す。
- 取決め（`src/contracts/launcher.ts` の `StdoutFrame`・`StderrFrame`）は変えない。台帳の表も変えない（置き場所は起動記録の id から決まるため）。

### 4.4 C：`codex exec` の承認の方針

- 事実：引数に `approval_policy` がなく、受注者の設定で「承認を求める」旨の警告が出た。`exec` は対話できないため、承認を求められた道具の呼出しは止まるか拒まれるおそれがある。受注者の設定はまだ確かめていない。
- 方式の案：`-c approval_policy="never"` を引数に足す（`--sandbox danger-full-access` は既にあり、受注者ユーザーと起動係で囲う前提は変わらない）。
- 確かめ方：受注者の設定ファイルは読まない。監督が、受注者として `codex exec` を引数だけ変えて2回流し（足す前と後）、警告の有無だけを見る（7.2 の R-3）。
- 直すかどうかは 6 の D-4。決まるまで、製造はこの項目に手を付けない。

### 4.5 試験の編成の切替え（`m12-*`、`m28-*` 共通）

- 編成を1つの値で表す：`{ design: {cli, model}, build: {cli, model}, accept: {cli, model} }`。既定は今の値（設計 codex/default、製造 codex/default、検収 copilot/`GeminiAPI/gemini-4-neon`）。
- 指定の仕方：1本目の準備（`m12-1-prepare`、`m28-1-prepare`）の引数 `--roster design=<cli>:<model>,build=<cli>:<model>,accept=<cli>:<model>` で指定し、結果ファイル（`verify-m12-state.json` 等）に保存する。2本目以降は結果ファイルから読み、引数での上書きは受け付けない（途中で変わって控えの照合がずれるのを防ぐ）。
- 提供元（`model_vendor`）：既知のモデル名の表（共通部品に置く。例：`default`＋codex → openai、`GeminiAPI/*` → google、`NRKCopilotWorkers/gpt-*` → openai、claude → anthropic）から決める。表にないモデル名は、`--vendor accept=<提供元>` 等で明示しない限り止める。
- 流す前の止め：`m12ModelTable` に替えて、編成から作るモデル表を使い、`src/hub/roster.ts` の判定と同じ規則（BR-014・BR-032・BR-058）で独立性を確かめる。台帳がまだないので、`evaluateIndependence` の中の段階間の判定を、DB に依らない純関数として切り出して共用する（ハブ側の振舞いは変えない）。違反があれば、違反の規則と段階を表示して、sudo の行を出す前に終了コード非0で止める。
- 起動係の設定に足す行：`editConfig` が、編成に出る (cli, model) の組をすべて `c.clis.<cli>.models` へ足す（`default` は足さない。既にあれば足さない）。モデル名は引数として渡し、シェルの文に埋め込まない。モデル名は英数字と `/._-` だけを許し、ほかの文字は準備の段で止める。
- 控えの照合（Issue #30）：書換え後の設定の値は、いまと同じく「監督が sudo の行を流した後に読んだ値」を `config_after_sha256` として記録する（`confirmBackupAfterSudo`）。編成の値も結果ファイルに残し、2本目以降で `planConfigBackup` が `keep` を返す条件は変えない。手で起動係の設定へ足す必要がない（足す行に含まれる）ので、手の書換えによる照合の止まりは起きない。
- 統括への指示文：`buildOrchestratorInstructions` の手順2を編成から作る。`m28-common.ts` の同じ文も、共通部品の関数を呼ぶ形にする（文の二重持ちをやめる）。
- 起動係の設定の点検（段1-2）も、編成に出るモデルすべてを見る。

## 5. 変更するファイル（予定）

| ファイル | 変更 |
|---|---|
| `src/hub/main.ts` | `buildWorkerPrompt`・`buildWorkerArgs` に purpose。C は D-4 次第 |
| `src/hub/jobs.ts` | `WorkerRuntime.buildArgs` の引数に purpose、呼出しで渡す |
| `src/hubgit/launcher-port.ts` | 出力フレームを保存部品へ渡す |
| `src/hubgit/launch-output.ts`（新規） | 保存・上限・伏せ字・本数の整理 |
| `src/hub/roster.ts` | 段階間の独立性の判定を純関数に切り出す（振舞いは変えない） |
| `src/hubgit/verify/m12-common.ts`、`m12-1-prepare.ts`、`m28-common.ts`、`m28-1-prepare.ts` ほか読み出し側 | 編成の指定・保存・止め・足す行・指示文 |
| 上の各ファイルの試験（`*.test.ts`） | 追加・更新 |
| `docs/setup/` の該当手順書 | `--roster` の使い方（製造で足す） |

## 6. 監督の判断を要する点

- **D-1 本物の CLI での確かめ（首席の要求1）**。推す案：確認スクリプトとは別に `src/hubgit/verify/m33-answer-live.ts` を作り、監督が自分のユーザーで流す。ハブを一時フォルダーで起こし、起動係を通さず、監督のユーザーで CLI を1つ（既定 claude。引数で替える）直接起こして、回答の起動の引数と依頼票で1回起動し、台帳に種類 answer の投稿が1件でき、`reply_to_post_id` が質問を指し、納品・判定がないことを確かめる。`/opt` と受注者ユーザーには触らない。監督の CLI の認証はそのまま使う（読み出さない）が、監督の使用量を消費する。ほかの案：(b) 作らず、実機の通し J-01〜J-06 の段2-5 だけで確かめる。(c) 受注者の CLI で起動係を通して確かめる（`/opt` に触る）。
- **D-2 回答が付いた後・再開の後の起動の文（4.2）を本 Issue で直すか**。推す案：本 Issue では直さず、現状の文を試験に固定し、別 Issue に起こす（実機で失敗は観測されていない）。ほかの案：引数の文にも「盤面を読んでから続ける」「再開の後は新しいクローンで、claim_contract が既に済んでいれば続きから」を足す。
- **D-3 出力の量と本数**。推す案：起動1回 256 KiB（先頭 64 KiB・末尾 192 KiB）、200 本。ほかの案：1 MiB／50 本、又は本数でなく日数（14 日）。
- **D-4 C を直すか**。推す案：R-3 で警告が消えることを確かめてから `-c approval_policy="never"` を足す（確かめが済むまで製造しない）。ほかの案：本 Issue から外し、別 Issue にする。
- **D-5 編成の指定の形**。推す案：準備の引数 `--roster`、結果ファイルに保存。ほかの案：環境変数、又は設定ファイル。

## 7. 受け入れ条件

### 7.1 自動（検収担当が流す。待受けを使わない）

すべて `npm run check` が終了コード0で通ることを前提とする（AC-0）。各項目は、指定した試験の名前（又は同等の記述）がある試験が通ることで合格とする。待受け（listen）を要する試験は本節に入れない。listen EPERM で流せない既存の試験があれば、その試験名を「未検証」として記録し、合格に数えない。

| 番号 | 確かめること | 合格の条件 |
|---|---|---|
| AC-0 | 全体 | `npm run check` が終了コード0 |
| AC-A1 | 回答の起動の引数（claude・codex・copilot・agy の4種すべて） | 引数の指示文が、依頼票のパス、`get_board`、`answer`、`reply_to_post_id` を含み、`register`・`claim_contract`・`submit_deliverable`・`submit_verdict` を含まない |
| AC-A2 | 段階によらない | AC-A1 が design・build・accept の3段階すべてで成り立つ |
| AC-A3 | 作業の起動 | 段階ごとの引数の文が、いまの文と同じ（設計・製造は `submit_deliverable`、検収は `submit_verdict` を含む） |
| AC-A4 | 起動の連携 | 回答の予約から起動したとき、`buildArgs` に `purpose: 'answer'` が渡り、同じ起動の依頼票の `hub.purpose` が `answer` である（代役の起動で、引数を記録して照合） |
| AC-A5 | 2つの文の照合 | 回答の起動の、引数の文と `hub.task` の両方が、許す道具名（`get_board`、`post_message`）を含み、禁止の道具名を含まない |
| AC-B1 | 保存 | 出力フレームを流すと、`launch-output/<id>.log` ができ、印付きで順に入る。フォルダー 0700、ファイル 0600 |
| AC-B2 | 量 | 1 MiB を流すと、ファイルは 256 KiB＋省略の1行以下で、先頭 64 KiB と末尾 192 KiB が元と一致する |
| AC-B3 | 伏せ字 | 起動のトークン、合言葉が、チャンクの境目をまたいで流れても、ファイルに現れない。`Bearer x`、`ghp_…` が伏せられる |
| AC-B4 | 本数 | 201 本目を閉じたとき、最も古い1本が消え、200 本になる |
| AC-B5 | 失敗の扱い | 保存先に書けなくても、起動の結果（終了コード・状態）は変わらず、ハブのログに1行出る。ハブのログに出力の中身が出ない |
| AC-R1 | 編成の既定 | `--roster` なしの準備で、モデル表・足す行・指示文が今と同じになる |
| AC-R2 | 編成の切替え | `--roster design=copilot:NRKCopilotWorkers/gpt-6.2-sol,build=copilot:NRKCopilotWorkers/gpt-6.2-sol,accept=…` で、足す行の引数と指示文の手順2とモデル表にそのモデルが出る。`m12` と `m28` の両方で |
| AC-R3 | 独立性で止める | 検収と設計の提供元が同じ編成で、準備が sudo の行を出す前に終了コード非0で止まり、違反の規則名を表示する。判定の結果が、同じ入力でのハブ側の `evaluateIndependence` と一致する |
| AC-R4 | 足す行と照合 | 一時フォルダーの根の起動係の設定に、表示された足す行の `editConfig` を（sudo なしで）当てた後、`confirmBackupAfterSudo` が ok を返し、2本目相当で `planConfigBackup` が `keep` を返す。替えた編成で |
| AC-R5 | 入力の検査 | 許さない文字を含むモデル名、表にない提供元で、準備が止まる |
| AC-R6 | 結果ファイル | 2本目以降に `--roster` を渡すと止まり、結果ファイルの編成が使われる |

### 7.2 実機（監督が流す。検収担当は結果の記録で合否を付ける）

| 番号 | 監督の操作 | 合格の条件 |
|---|---|---|
| R-1 | D-1 で (a) が選ばれた場合：`m33-answer-live` を1本流す | 台帳に種類 answer の投稿が1件、`reply_to_post_id` が質問を指す。納品・判定が0件。出力のファイルがある |
| R-2 | 実機の通し（J-01〜J-06。Issue #16 の手順）を、必要なら `--roster` で替えた編成で流す | 段2-5 で回答の投稿ができ、J-01〜J-06 がそれぞれ記録される。起動係の設定を手で書き換えずに、控えの照合を通る |
| R-3 | D-4 で直すことにした場合：受注者として `codex exec` を承認の方針の有無で流す | 足した後の出力（B の保存ファイル）に、承認を求める旨の警告がない |

実機の項目を流していないときは「未検証」とし、自動の項目の合格で代えない。

## 8. 基本設計書・既存の設計とのずれ

- 基本設計書と既存の設計書（Issue 16 の 2.5.3）は、回答の起動の依頼票の文を決めているが、CLI の引数の文を目的で分けることを書いていない。本設計で引数の文を目的で分ける。基本設計書の書換えは本 Issue で行わない。
- B の出力の保存先は、基本設計書のハブの領域の配置に載っていない。追記するかは監督が決める（本設計では書き換えない）。

## 9. 先送りにする点

- 回答が付いた後・再開の後の起動の文の改善（D-2 で直さない場合）。再開の後に `claim_contract` を再度呼んだときの振舞いの確認。
- 出力の伏せ字の網羅（既知の型以外の秘密）。
- 出力を画面から読めるようにすること。
- 起動係（`src/launcher/`）の変更。
