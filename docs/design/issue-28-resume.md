# Issue 28 設計書　一時停止からの再開（A-14e と Issue #20 の一部を含む）

状態：【設計案】（監督の設計承認の前）。基本設計書へ移す内容は、基本設計書の側では【設計案】の印のままとする。

| 版 | 日付 | 内容 |
|---|---|---|
| 0.1 | 2026-12-11 | 初版。監督の決定（2026-12-10、2026-12-11）を反映 |
| 0.2 | 2026-12-11 | 設計書の独立レビュー（Codex GPT Sol）の指摘のうち、統括担当が真と評価した13件を反映（末尾「レビューの反映（版0.2）」） |

---

## 0. 位置づけ

### 0.1 背景

Issue #16 で、担当の障害（成果を出さない終了、終了コードが0でない、期限切れ、起動の失敗）でチケットを一時停止（遷移表 No.20、理由 `cli_failure`）へ移すようになった。しかし、一時停止から戻る道（No.22）がなく、障害のたびに起票し直すことになる。また、監督がプロセスを止める経路（Issue #16 の受け入れ条件 A-14e の「監督の取消し又は一時停止」）が、ハブにない（Issue #16 の設計書の末尾「実装の独立レビューの指摘による補足」の A-14e の行）。Issue #20 は、作業クローンの作成が拒否されたチケットをやり直す道がないことを挙げている。

### 0.2 監督の決定（原文と出所）

| 日付・出所 | 原文 | 読み（統括担当・設計担当の読み。原文とは分ける） |
|---|---|---|
| 2026-12-10。Issue #28 の本文（Issue #16 の設計承認） | 「4の再開はIssue化し、本件がマージされ次第並列で着手とします。」 | 一時停止からの再開を、Issue #16 のマージの後に、別の Issue（この Issue）で作る |
| 首席統括担当の中継 | 「#28+A-14eは着手可能ですか？」 | Issue #16 の A-14e（監督の取消し・一時停止でプロセスを止める経路）を、この Issue で併せて扱う |
| 首席統括担当の中継 | 「#28の編成は検収と実装レビューを逆にして起動お願いします。」 | 編成の指定。設計の中身には関わらない |
| 2026-12-11。ヒアリングへの答え（首席統括担当の中継。首席が質問1〜6の表を示し「質問1〜4と6は A、質問5は B で進めてよいですか？」と尋ねたことへの答え） | 「5だけBで進める」 | 下の表のとおり、質問1〜4・6 は推す案 A、質問5 は B |

ヒアリングの各質問の、採った案の読み（統括担当のヒアリングのメモの推す案の文による）：

| 質問 | 採った案 | 中身 |
|---|---|---|
| 1 再開の入口 | A | 監督の判子 `stamp_resume`（判子の画面、合言葉）だけ。統括の MCP `resume` は作らない（要件が「表内切替えの後」に限り、切替え PR-215 が未実装のため） |
| 2 理由の解消の決め方 | A | 停止の理由が `cli_failure`・`supervisor` だけなら、監督の再開の判子を「解消した」という申告として扱う。ほかの理由がある、そのチケットの担当のプロセスが終わっていない、枠が「終了未確認」で止められている、ときは拒否。対象版の再照合（No.23 への移り）と外部操作の照合（PR-219）は作らない |
| 3 A-14e の範囲 | A | 判子を2つ作る。`stamp_pause`（理由 `supervisor`）と `stamp_cancel`（No.24）。どちらも起動中のプロセスを止め、識別子を失効させ、起動の予約を取り消す。取消しで作業クローンを破棄しない（未コミット差分の有無だけ通知に書く） |
| 4 Issue #20 | A | 作業クローンの作成が拒否されたときも一時停止（`cli_failure`）へ移し、再開の判子でやり直せるようにする。この1点だけ |
| 5 ハブの再起動の後 | **B** | 一時停止中のチケットに限り、ハブの再起動の後も再開の判子を通す |
| 6 実機の確認 | A | 確認スクリプト3本（#16 の `m12-*` と同じ形）で通し1回。一時停止 → プロセスが消えたことの確認 → 再開（未コミット差分の有無が出る）→ 新しい起動識別子で製造が続き完了まで。取消しは別の短いチケットで1回。障害をわざと起こす筋書きは実機に入れない |

ヒアリングのメモの3節で「質問にしないで、こう進める」とし、異議の出なかった点：再開の後は停止前の状態の番の枠を新しい起動識別子で予約する（種別は Issue #16 の 2.5.1 のまま。判子待ちの状態へ戻るときは起動しない）。未コミット差分の有無は再開の判子の画面と通知に出し、差分があっても拒否しない。一時停止・再開・取消しは統括担当と監督へ通知する。

### 0.3 Issue の「できたと言える条件」（案）との対応

| 条件（Issue 本文、案） | この設計での扱い |
|---|---|
| 障害で一時停止になったチケットを、監督（又は統括）の操作で再開でき、停止前の状態から続きが進む | 監督の判子だけで満たす（質問1 A）。2.3、2.4。B-07、J-04、J-05 |
| 停止の理由が解けていないときは、再開が拒否される | 2.3.2 の拒否の条件で満たす。「解けた」の判定は質問2 A の読み。B-10 |
| 再開のとき、作業クローンの未コミット差分の有無が示される | 2.3.1（追跡済みファイルの差分に限る。5章）。B-12、J-04 |

### 0.4 範囲

範囲に入れるもの：

1. 判子3つ：一時停止 `stamp_pause`（No.20）、再開 `stamp_resume`（No.22）、取消し `stamp_cancel`（No.24）と、その画面と API。
2. 一時停止・取消しでの、プロセスの終了、識別子の失効、起動の予約（待ち行列と `wake_requests`）の取消し（A-14e）。
3. 再開の後の起動の予約（新しい起動識別子）。
4. 作業クローンの未コミット差分の有無の表示（再開と取消しの画面、通知）。
5. 作業クローンの作成の拒否での一時停止（Issue #20 の1点）。
6. ハブの再起動の後の、一時停止中のチケットの再開（質問5 B）と、凍結中のチケットの取消し。
7. 実機の確認スクリプト3本。

範囲に入れないもの（10章）：統括の `resume`、対象版の再照合、PR-219 の照合、取消しでの作業クローンの破棄と本線の写しの参照の削除、ほかの停止の理由の解消の確かめ、起動係の変更。

---

## 1. いまの実装（`6020d5f` で読んで確かめた範囲）

| 点 | 確かめた内容 | 場所 |
|---|---|---|
| 遷移表 | No.20 は `hub_pause@hub` だけで `inFirstScope: true`。No.22 は `resume@orchestrator`、No.24 は `stamp_cancel@supervisor` で、ともに `inFirstScope: false`。1行の `steps` は commit がちょうど1つ（取決めの `refine`） | `src/hub/transition-table.ts`、`src/contracts/transitions.ts` |
| 状態機械 | `applyTransition` は `inFirstScope: false` の行を例外で拒否し、commit 段の操作と実行者が一致しなければ例外。No.20 で `paused_from_state` と `pause_reasons_json` を書く。No.22 の遷移先（`paused_from`）の照合と、停止の情報の消去はない | `src/hub/state-machine.ts` |
| 停止の理由 | 取決めに7つ（`quota`、`cli_failure`、`auth_expired`、`hub_restart`、`reconcile_wait`、`blocked_report`、`supervisor`）。コードが入れるのは `cli_failure` だけ | `src/contracts/domain.ts`、`src/hub/jobs.ts` の `pauseForFailure` |
| 承認記録の種類 | `pause_command`、`resume_command`、`cancel` が既にある（台帳の CHECK も同じ一覧から作る） | `src/contracts/domain.ts`、`src/contracts/ledger-schema.ts` |
| 判子 | 実装は設計承認だけ（`submitDesignApproval`）。冪等（`beginIdempotency`）、拒否の記録、承認記録の追記、遷移、起動の予約の形がある | `src/hub/stamps.ts`、`src/contracts/ui-api.ts`、`src/contracts/ports.ts` の `StampService` |
| プロセスを止める | `killLaunch(launchId, reason)`。`pgid` が未設定なら `pendingKillReasons` に置く。終了を確かめられないと `blockedSlots`（メモリ）に枠を入れ、統括・監督へ通知。確かめられたら `end_reason` を `killed`（又は `timeout`）にする | `src/hub/jobs.ts` 271行付近 |
| 終了の見分け | `end_reason = 'killed'` は判定も通知もせず、その枠の `pending` を `superseded` にする（Issue #16 の 2.6.2 の2） | `jobs.ts` の `classifyLaunchEnd` |
| 起動の予約 | 待ち行列 `launchQueue` はメモリ。予約の処理は、チケットの鍵（`tryAcquireTicketLock`）を、前提の確かめから `runLaunchCli` の登録まで持つ | `jobs.ts` の `scheduleLaunch`、`processLaunchReservationBody` |
| クローン作成の拒否 | 操作記録と、統括・監督への通知だけで、`null` を返して起動をやめる。チケットは元の状態のまま | `jobs.ts` の `ensureCloneForLaunch`（1160行付近） |
| 作業クローン | `clones` は枠ごとに1行（`slot_id` が UNIQUE）。起動のたびに、作業ブランチの先頭から新しい場所に作り、行の `path` を書き換える。前のクローンのフォルダーは残る | `jobs.ts` 1148〜1210行 |
| 未コミット差分 | 起動係の `clone-status` が `dirty_tracked` を返す。ハブの口は `launcher.cloneStatus`（納品の受付で使用中） | `src/launcher/operations.ts`、`src/contracts/launcher.ts`、`src/hubgit/launcher-port.ts` |
| 凍結 | ハブの起動のとき `minAcceptTicketWorkSeq` = 作業通番の最大値を持ち、それ以下の未完了チケットへの操作・判子・起動・終了の見分け・マージの照合を拒否又は飛ばす。起動のときに、`revoked_at IS NULL OR ended_at IS NULL` の起動記録を、`revoked_at = COALESCE(revoked_at, 起動時刻)`、`revoke_reason = COALESCE(revoke_reason, 'hub_restart')`、`ended_at = COALESCE(ended_at, 起動時刻)`、`end_reason = COALESCE(end_reason, 'killed')` で閉じる | `src/hub/hub.ts` 112行付近、`operations.ts` の `checkTicketAcceptable`、`stamps.ts` 263・428行、`jobs.ts` 921・1457・1686行 |
| 製造の納品 | 受理と同じトランザクションで No.8 により `accepting` へ移る。その後、作業ブランチの更新（`pendingBranchUpdates`、失敗は `failedBranchUpdates`。どちらもメモリ）と検査（`check_runs`）が非同期に続く。検査が終わっていないと検収の判定は `checks_not_finished` で拒否される | `operations.ts` 1463行付近・1662行付近、`jobs.ts` 352〜430行 |
| 監督への後追いの通知 | 一時停止・判子待ちへの遷移で、統括が待っていなければすぐ、待っていれば期限の後に受け取っていなければ、監督への通知を1件足す（Issue #16 の 2.2） | `state-machine.ts` の `enqueueCommitItem`、`events.ts` の `onAttention`・`flushPending` |
| 起こす仕事の対象 | `slotOwesDeliverable` は、今の状態へ入った最新の遷移の時刻より後に、その枠の受理済みの納品・判定がなければ真。その枠の担当に回答のない質問があれば偽 | `wake.ts` 94行付近 |
| クローンの場所 | `<clonesDir>/<作業番号>/<枠>`（世代1）又は `<枠>-g<世代>`。世代は起動記録の最大＋1 なので、起動記録を作る前に失敗すると、次の試みも同じ場所を選ぶ | `jobs.ts` 1149行 |
| ハブの停止 | `shutdown` が未終了の起動のプロセスグループを止める（失敗は無視） | `jobs.ts` の `shutdown` |

---

## 2. 作るもの

### 2.1 遷移表と状態機械

- 取決め `TransitionRow` に、任意の項目 `altCommits: TransitionStep[]`（各要素の `role` は `commit`）を足す。commit の段の代わりに使える「操作と実行者」の組である。`refine` に「`altCommits` の各要素は `role: 'commit'`」を足す。既存の行は項目を持たない。
- 遷移表：
  - No.20：`altCommits: [{ op: 'stamp_pause', actor: 'supervisor', role: 'commit' }]`。
  - No.22：`steps` は今のまま（`resume@orchestrator`）。`altCommits: [{ op: 'stamp_resume', actor: 'supervisor', role: 'commit' }]`。`inFirstScope: true`。
  - No.24：`inFirstScope: true`（`steps` は今のまま）。
- `applyTransition`：
  - 操作と実行者の照合を、「commit 段、又は `altCommits` のどれか」に一致すれば通すように改める。
  - 遷移先が `paused_from` の行では、`toState` がチケットの `paused_from_state` と等しいことを確かめる（違えば例外）。
  - 一時停止から出る遷移（遷移元が `paused`）では、同じ更新で `paused_from_state = NULL`、`pause_reasons_json = '[]'` にする。
  - 遷移の記録（DT-04）の `from_paused_json`・`to_paused_json` は今のまま NULL（10章）。
- 統括の MCP `resume` は作らない（質問1 A）。No.22 の `steps` の `resume@orchestrator` を呼ぶ口は無いままである。

### 2.2 一時停止の判子 `stamp_pause`（No.20、理由 `supervisor`）

入力 `PauseStampInput`：`idempotency_key`、`work_no`、`shown_target: { state, last_transition_seq }`（画面に出した時点のチケットの状態と遷移の通番）、`reason`（1〜4000字、必須。表D3-9）。

拒否の条件（上から順に見て、最初に当たったもの。区分／条件名）：

| 順 | 条件 | 区分／条件名 |
|---|---|---|
| 1 | セッションがない、入力の形が違う、理由が空 | `unauthenticated`／`missing_session_ref`、`invalid_input`／`invalid_pause_input` |
| 2 | 作業番号の検査数字が違う、チケットがない | `invalid_input`／`invalid_work_no`、`precondition`／`ticket_not_found` |
| 3 | ハブが受付を止めている | `not_accepting`／`hub_not_accepting` |
| 4 | 凍結中（2.7）である | `not_accepting`／`existing_ticket_frozen` |
| 5 | 終端（`done`、`cancelled`） | `state_mismatch`／`ticket_terminal` |
| 6 | すでに一時停止 | `state_mismatch`／`already_paused` |
| 7 | `shown_target` が今の状態・遷移の通番と違う | `state_mismatch`／`shown_target_stale` |

処理の順（3つの判子に共通。2.3.3 も見る）：

- 段A（トランザクション）：`beginIdempotency`。控えがあれば（同じキーで確定済み・処理中・衝突）、今の設計承認と同じく控えの応答を返して終わる。このとき、プロセスの停止も起動の予約も**始めない**。控えがなければ、上の拒否の条件を見る。
- 段B（トランザクションの外）：再開と取消しは、ここで起動係の `clone-status` を問い合わせる（2.3.1）。一時停止は何もしない。
- 段C（確定のトランザクション）：拒否の条件を**もう一度すべて**見直す（段Bの間に状態が変わりうるため）。当たれば、拒否で冪等の記録を閉じる。当たらなければ、下の1〜7を行う。
- 段D：段Cで新しく確定したときだけ、同期のまま（`await` を挟まずに）停止の処理中の印（2.6）を付け、2.6 の処理又は 2.4 の予約を始める。

成立のとき、1つのトランザクション（段C）で次を行う。

1. 承認記録（種類 `pause_command`、入力は理由、`shown_target`）を追記する。
2. 監督名義の `command` の投稿（宛先 `orchestrator`、要約「一時停止：<理由>」）。
3. No.20 を `stamp_pause@supervisor` で実行（`pauseReasons: ['supervisor']`、証拠は承認記録）。
4. そのチケットの未失効（`revoked_at IS NULL`）の起動記録をすべて失効させる（`revoked_at = now`、`revoke_reason = 'killed'`）。納品・判定ですでに失効した行、すでに終了を記録した行の `revoke_reason`・`end_reason` は書き換えない（2.6 の優先順）。
5. そのチケットの枠の `wake_requests` のうち `pending`・`reserved` を `superseded`（`ticket_not_workable`）にする。
6. 統括担当と監督へのハブ名義の通知（宛先 `orchestrator`・`supervisor`、要約は「作業番号 …：監督の指令で一時停止しました（理由：supervisor）。止める起動：#…」。この文の先頭の固定の句「監督の指令で一時停止しました」を、試験で数える印にする。2.10）。
7. 冪等の記録を `accepted` にし、操作記録を残す。

応答：`{ state: 'paused', transition_no: 20, approval_record_seq, stopping_launch_ids: number[] }`。

段Dで、2.6 の「チケットの起動を止める処理」を呼ぶ（応答は止め終わるのを待たない）。

### 2.3 再開の判子 `stamp_resume`（No.22）

#### 2.3.1 画面に出す確かめ（読むだけの API）

`GET /api/tickets/:work_no/stamp-check` は次を返す（`StampCheckOutput`）。

- `state`、`last_transition_seq`、`paused_from_state`（一時停止でなければ null）、`pause_reasons`、`frozen`（2.7 の判定）。
- `clones`：そのチケットの枠ごとに `{ phase, dirty: true | false | null }`。`clones` の行（`discarded_at IS NULL`）の `path` を起動係の `clone-status` に問い合わせ、`dirty_tracked` を入れる。行がない、又は問合せが失敗したら `null`（画面は「不明」と出す）。`dirty_tracked` は**追跡済みファイルの**差分だけを見る（未追跡のファイルは見ない。5章）。画面と通知の語は「追跡済みファイルの未コミット差分：あり／なし／不明」とする。
- `resume_blockers`：2.3.2 の順4〜13 の条件のうち、今当たるものの条件名の一覧（空なら再開できる見込み）。表示のためだけで、判子の成否は 2.3.2 で改めて決める。

#### 2.3.2 判子

入力 `ResumeStampInput`：`idempotency_key`、`work_no`、`shown_target: { state: 'paused', last_transition_seq }`、`shown_clones`（2.3.1 で画面に出した `clones` をそのまま。承認記録に残すためで、判定には使わない）。

拒否の条件（上から順に、最初に当たったもの）：

| 順 | 条件 | 区分／条件名 |
|---|---|---|
| 1 | セッションがない、入力の形が違う | `unauthenticated`／`missing_session_ref`、`invalid_input`／`invalid_resume_input` |
| 2 | 作業番号の検査数字が違う、チケットがない | `invalid_input`／`invalid_work_no`、`precondition`／`ticket_not_found` |
| 3 | ハブが受付を止めている | `not_accepting`／`hub_not_accepting` |
| 4 | 一時停止でない。凍結中（2.7）なら `existing_ticket_frozen`、そうでなければ `state_not_paused` | `not_accepting`／`existing_ticket_frozen`、`state_mismatch`／`state_not_paused` |
| 5 | `shown_target` が今の遷移の通番と違う | `state_mismatch`／`shown_target_stale` |
| 6 | `paused_from_state` が NULL | `precondition`／`paused_from_missing` |
| 7 | 停止の理由に `cli_failure`・`supervisor` 以外がある（質問2 A） | `precondition`／`pause_reason_unresolved`（`detail.reasons` に今の理由の一覧） |
| 8 | そのチケットが「停止の処理中」（2.6 の印がある） | `precondition`／`stop_in_progress` |
| 9 | そのチケットに、終了していない起動記録（`ended_at IS NULL`）がある | `precondition`／`launch_still_running` |
| 10 | そのチケットの枠が「終了未確認」で止められている（`blockedSlots`） | `precondition`／`slot_end_unconfirmed` |
| 11 | そのチケットに「ハブの起動のときに閉じられた起動記録」（2.7.3）がある | `precondition`／`end_unconfirmed_before_restart` |
| 12 | 作業ブランチの更新が処理中又は失敗のまま（`pendingBranchUpdates`・`failedBranchUpdates` にチケットがある） | `precondition`／`branch_update_unfinished` |
| 13 | そのチケットに、終わっていない検査（`check_runs` の `ended_at IS NULL`）がある | `precondition`／`checks_unfinished` |

順12・13 は、納品の後処理の途中で一時停止した場合の扱いである（2.4.1）。

成立のとき、1つのトランザクション（2.2 の段C）で次を行う。

1. 承認記録（種類 `resume_command`。入力に `shown_clones` を含む）を追記する。
2. 監督名義の `command` の投稿（宛先 `orchestrator`、要約「再開」）。
3. No.22 を `stamp_resume@supervisor` で実行（`toState = paused_from_state`）。停止の情報は 2.1 により消える。
4. 統括担当と監督へのハブ名義の通知。要約は固定の句「監督の指令で再開しました」で始め、戻った状態、各枠の追跡済みファイルの未コミット差分（「あり」「なし」「不明」。`shown_clones` ではなく、2.2 の段Bで問い合わせた値）、起動を予約したかどうかを入れる。段Bの値は、承認記録の入力にも `checked_clones` として残す（通知と承認記録の値が同じになる。J-04）。
5. 起動の予約を決める（2.4）。積むのは 2.2 の段D。
6. 冪等の記録と操作記録。

応答：`{ state, transition_no: 22, approval_record_seq, launch_scheduled: boolean }`。

未コミット差分があっても拒否しない（0.2 の異議の出なかった点）。再開の後の起動は、作業ブランチの先頭から新しい作業クローンを作る（今の D-2 のまま）。前の作業クローンの未コミット差分は、新しい起動へ引き継がれない。通知の要約にこの1文を入れる（「未コミット差分は新しい起動へ引き継がれません。前の作業クローンは残っています」）。

#### 2.3.3 二重押しと冪等

- 同じ冪等キー・同じ中身：最初の応答をそのまま返す（今の `beginIdempotency` の動き）。同じキーで中身が違えば今の衝突の拒否。
- 別のキーで2回目：状態が一時停止でないので、順4 の `state_not_paused` で拒否される。遷移と起動は1回だけ。
- 一時停止・取消しの判子も同じ。
- 控えの応答を返すときは、プロセスの停止も起動の予約も始めない（2.2 の段A）。たとえば、一時停止 → 再開で新しい起動が動いている間に、前の一時停止の判子を同じキーで送り直しても、控えの応答が返るだけで、新しい起動は止まらない（B-06）。

### 2.4 再開の後の起動の予約

再開のトランザクションの中で、戻った状態 S について次を決め、トランザクションの後に `scheduleLaunch` で積む（設計承認の判子と同じ形）。

- S が `opened`・`designing` なら設計の枠、`building` なら製造の枠、`accepting` なら検収の枠（`wake.ts` の `PHASE_STATES` と同じ対応）。それ以外（`awaiting_design_approval`、`awaiting_merge` など）は起動しない。
- 最新の編成表にその枠がない、又はその枠が「その状態の番で、すでに納品・判定を受理されている」なら起動しない。この判定には `slotOwesDeliverable` をそのまま使わない（再開の後は「今の状態へ入った最新の遷移」が No.22 になり、停止の前に受理した納品・判定が見えなくなるため）。`wake.ts` に `slotDeliveredInCurrentTurn(db, ticket, slot)` を足し、「今の状態へ入った遷移」を `transition_no <> 22` の遷移のうち `to_state` が今の状態の最新のもの（一時停止の前にその状態へ入った遷移）として、その時刻より後の受理済みの納品（検収の枠は判定）の有無を見る。回答のない質問は見ない（監督の再開を、続けてよいという指令として扱う。起動の指示は `work` のままで、盤面を読めば質問と回答が分かる）。`slotOwesDeliverable` 自体は変えない。
- 予約：`purpose: 'work'`、`triggerSeq` = No.22 の遷移の通番、`expectedMaxGen` = その枠の今の世代の最大値、`rosterVersion` = 最新の編成表の版、`wakeRequestIds` なし。種別の決め方は Issue #16 の 2.5.1（遷移による起動はすべて `work`）のまま。
- 起動の前の確かめ（`checkLaunchPreconditions`）は今のまま通る（世代は最大値＋1、識別子は新しく発行される。BR-057 の「一時停止からの再開による再起動」での世代の前進）。

#### 2.4.1 納品の後処理の途中で止めた場合

製造の納品は受理と同時に No.8 で `accepting` へ移り、作業ブランチの更新と検査が後に続く（1章）。一時停止が、その途中に入った場合は次のとおりとする。作り込みを避け、終わるのを待つ（拒否する）側に倒す。

| 一時停止の時点 | 再開の判子 | 再開の後 |
|---|---|---|
| 作業ブランチの更新が処理中 | 終わるまで `branch_update_unfinished` で拒否 | 更新が終わると、今のコードのまま検査が始まる（状態は変えない処理なので、一時停止中でも進む） |
| 作業ブランチの更新が失敗のまま（`failedBranchUpdates`） | `branch_update_unfinished` で拒否し続ける。残る道は取消しだけ（10章） | ― |
| 検査が処理中 | 検査が終わるまで `checks_unfinished` で拒否 | 戻る状態は `accepting`。検収の枠に、受理済みの判定がなければ起動を予約する（2.4） |
| 検査の途中でハブが再起動した（`check_runs` が終わらないまま残る） | `checks_unfinished` で拒否し続ける。残る道は取消しだけ（10章） | ― |

製造は、作業ブランチの更新と検査の後の処理（`scheduleAdvanceWorkBranch` の `nextLaunch` の予約を含む）が、一時停止中・取消しの後に状態を進めたり起動を予約したりしないことを確かめる。予約は 2.6 の6（起動の前の確かめ）で止まる。遷移をしているなら、状態の照合を足す。B-17。

### 2.5 取消しの判子 `stamp_cancel`（No.24）

- 入力 `CancelStampInput`：`idempotency_key`、`work_no`、`shown_target: { state, last_transition_seq }`、`reason`（必須）、`shown_clones`。
- 拒否：一時停止と同じ順1〜3、5、7。順4 の凍結は**当てない**（2.7.2）。一時停止中は拒否しない（No.24 の遷移元は一時停止を含む）。処理の順は 2.2 の段A〜D。
- 成立：承認記録（種類 `cancel`。入力に段Bの `checked_clones`）、監督名義の `command` の投稿、No.24（`stamp_cancel@supervisor`、`cancelled`）、未失効の起動記録の失効（`killed`）、`wake_requests` の `superseded`（`ticket_not_workable`）、統括担当と監督への通知（要約は固定の句「監督の指令で取り消しました」で始め、理由、止める起動、各枠の追跡済みファイルの未コミット差分「あり／なし／不明」、「作業クローンと作業ブランチは残しています」を入れる。そのチケットに 2.7.3 の `boot_close_launch` の操作記録のある起動があれば、「ハブの再起動の前の起動 #… のプロセスは、ハブからは止められません。ハブ機で確かめてください」を足す）。段Dで 2.6 を呼ぶ。
- 作業クローンの破棄、本線の写しの参照の削除（BR-028）は作らない（質問3 A。10章）。`clones.discarded_at` は書かない。

### 2.6 チケットの起動を止める処理（A-14e を監督の経路で満たす）

`JobCoordinator` に `stopTicketLaunches(ticketId)` を足す。一時停止と取消しの判子が、2.2 の段Dで呼ぶ（`trackTask` で追う）。

「停止の処理中」の印：`JobCoordinator` にメモリの集合 `stoppingTickets` を持つ。段Cの確定の直後に、`await` を挟まず同期で印を付け、下の4の後（失敗・例外でも `finally` で）外す。印がある間、再開の判子は 2.3.2 の順8 `stop_in_progress` で拒否する（段A・段Cの両方で見る）。これで、確定から `killLaunch` が終わるまでの間（起動記録の `ended_at` がまだ埋まっていない、又は終了の記録が先に届いて埋まったが、止めた結果の `blockedSlots` がまだ決まっていない間）に再開が通ることを防ぐ。ハブの再起動で印は消えるが、そのときは 2.7.3 の条件で守る。

1. 待ち行列 `launchQueue` から、そのチケットの予約をすべて外す（`queuedKeys` も消す）。
2. チケットの鍵を取る（取れるまで待つ）。起動の準備中（鍵を持って、前提の確かめから `runLaunchCli` の登録まで）の予約があれば、その終わりを待つことになる。準備中の予約は、起動記録を作る前の確かめ（`checkLaunchPreconditions`）で状態が合わず止まるか、起動記録を作った後なら、次の3で止められる。
3. そのチケットの `ended_at IS NULL` の起動記録ごとに `killLaunch(id, 'killed')` を呼ぶ（`pgid` が未設定なら、今の `pendingKillReasons` の仕組みで、起動の通知の到着時に止まる）。
4. 鍵を放す。印を外す。

あわせて、起動の予約の処理（`processLaunchReservationBody`）を次のとおり直す。

5. チケットの鍵を取った**後**にも、`blockedSlots` にその枠があるかを見直し、あれば止める（今は鍵の前に1回見るだけで、鍵を待つ間に停止の処理が `blockedSlots` を足しても気づかない）。
6. 起こす仕事の予約（`wakeRequestIds` がある）は、起動記録を作る前の確かめ（`checkLaunchPreconditions`）で、対応する `wake_requests` の行がすべてまだ `reserved` であることを確かめる。そうでなければ `wake_superseded` で止める（監督への「起こせませんでした」の通知は出さない。行はすでに止めた側が閉じている）。鍵待ちの間に一時停止 → 再開が入ると、状態は元に戻るが、行は一時停止で `superseded` になっているので、ここで止まる。遷移による予約は、今の `transition_changed`（遷移の通番の照合）で止まるので、直さない。

止める処理と、ほかの終わり方が重なったときの優先（Issue #16 の 2.6.2 の順と、その補足「記録済みの `end_reason` は後から書き換えない」のまま）：

- 納品・判定で失効済み（`revoke_reason` が `delivered`・`verdict`）の起動：2.2 の4 で失効させない。`stopTicketLaunches` の `killLaunch` は今のコードどおり理由を `delivered`・`verdict` として呼ぶ（2.6.2 の順1 が先に当たる）。
- 期限切れ・起動の失敗・プロセスの終了がすでに記録されている起動：`ended_at` が埋まっているので `killLaunch` は何もしない。記録済みの `end_reason` を `killed` に書き換えない。期限切れ・終了コードが0でない場合は、今のとおり `pauseForFailure` が理由に `cli_failure` を足す（一時停止中）か、何もしない（取消し）。
- 止める処理の後に終了が記録される起動：`end_reason = 'killed'`（2.6.2 の順2）。

終了の記録とのつながり（Issue #16 の 2.6.2）：

- 止められた起動は `end_reason = 'killed'` で終わり、2.6.2 の2（判定なし、通知なし、`pending` を `superseded`）に当たる。止めた側の通知は 2.2・2.5 の6 で出している。
- 止める前にプロセスが自分で終わった場合：終了コード0なら、チケットが一時停止・取消しなので「出すべき成果」がなく（2.6.1 の2）、待機（`waiting`）として記録される。終了コードが0でなければ 2.6.2 の4 に当たり、`pauseForFailure` は、一時停止中なら理由に `cli_failure` を足すだけ、取消し（終端）なら何もしない（今のコードのまま）。理由が `supervisor` と `cli_failure` の2つになっても、再開は通る（2.3.2 の順7）。
- 終了を確かめられない場合（起動係が残っていると返す、又は起動係の口の失敗）：今の `killLaunch` のとおり、枠を `blockedSlots` に入れ、統括・監督へ通知する。起動記録は `ended_at IS NULL` のまま残る。この間、再開は 2.3.2 の順9 で拒否される。後でプロセスが終わって終了が記録されても、枠が `blockedSlots` にある間は順10 で拒否される。終了の記録が、止めた結果（`blockedSlots` への追加）より先に届く順でも、印（順8）がある間は拒否され、印が外れる時点では `blockedSlots` が決まっているので、順10 で拒否される（B-04）。`blockedSlots` を解く口（表D7-3 の「終了を確認した」のハブ機上のコマンド、DQ-15）は、この Issue では作らない（10章）。今のコードでは、同じ枠の後の `killLaunch` が成功したとき、又はハブの再起動で解ける。
- 残る穴：終了が記録された（`ended_at` が埋まった）後に `blockedSlots` だけで止めていた枠は、ハブを再起動すると `blockedSlots` が消え、2.7.3 の条件にも当たらない（起動記録は起動の前に閉じている）ため、再開が通る。個人用の規模なので潰さない（10章）。
- 一時停止中・取消しの後の、納品の後処理：2.4.1。

### 2.7 ハブの再起動の後（質問5 B）

#### 2.7.1 凍結の判定を1か所にまとめる

新しい部品 `src/hub/freeze.ts` に、凍結の判定 `isTicketFrozen(db, ticket, freeze)` を置く。`freeze` は `{ minAcceptTicketWorkSeq, bootTransitionSeq }`（どちらもハブの起動のときに決める数。メモリに持つ）。

凍結である ⇔ 次の全部を満たす。

1. チケットが終端でない。
2. `ticket.work_seq <= minAcceptTicketWorkSeq`（再起動より前のチケット）。
3. そのチケットに、`transition_no = 22` で `seq > bootTransitionSeq` の遷移の記録が**ない**（この起動の後に、再開の判子で再開していない）。

`bootTransitionSeq` は、ハブの起動のトランザクション（`hub.ts` の3）で、`transitions` の `MAX(seq)` を読んで決める。

今の6か所の判定（`operations.ts` の `checkTicketAcceptable`、`stamps.ts` の2か所、`jobs.ts` の `checkLaunchPreconditions`・`classifyLaunchEnd`・`runMergeCheckBody` の SQL）を、この部品に置き換える。`runMergeCheckBody` は、`work_seq > ?` の条件を外して `awaiting_merge` のチケットを読み、`isTicketFrozen` で飛ばす。

#### 2.7.2 判子ごとの扱い

| 判子 | 凍結中のチケット |
|---|---|
| 再開 | 一時停止中なら通す（凍結の判定は当てない）。一時停止中でなければ `existing_ticket_frozen` で拒否 |
| 一時停止 | `existing_ticket_frozen` で拒否（凍結中の作業中のチケットを、一時停止と再開の組で解くことを許さない。質問5 B の範囲を「一時停止中のもの」に限るため） |
| 取消し | 通す（終端にするだけで、起動を予約しない。Issue #20 の「起票し直す道」を、再起動の後にも使えるようにする。9章 判断2） |
| 設計承認 | 今のまま（凍結中は拒否） |

再開が成立すると、2.7.1 の3 により、そのチケットは凍結から外れ、以後の起動・納品・判定・判子・終了の見分け・マージの照合は、再起動の後のチケットと同じに扱われる。台帳の版は変えない（遷移の記録から判定するため）。

#### 2.7.3 再々起動と、再起動のときに終わっていなかった起動

- 再々起動：新しい `minAcceptTicketWorkSeq` と `bootTransitionSeq` を取り直すので、再開したチケットも、その時点で一時停止中でなければ凍結に戻る。一時停止中なら、もう一度再開の判子を通せる。今の凍結の考え方（再起動の前のものは止める）と同じ。
- 「ハブの起動のときに閉じられた起動記録」は、操作記録（DT-22 `operation_log`。既存の表）で見分ける（台帳の版は変えない。`operation` は自由な文字列で CHECK の縛りがなく、`caller_kind = 'hub'`・`result = 'accepted'` は CHECK の範囲内であることを実物で確かめた）。ハブの起動のトランザクション（`hub.ts` の3）で、`launches` を閉じる UPDATE の**前に** `ended_at IS NULL` の行を読み、行ごとに操作記録を1行足す：`caller_kind = 'hub'`、`caller_ref = 'hub'`、`operation = 'boot_close_launch'`、`target = 'launch:<id>'`、`result = 'accepted'`、`detail = { ticket_id, revoke_reason（閉じる前の値。NULL 又は 'killed' など） }`。版0.2 の初めの案（`revoke_reason = 'hub_restart' AND end_reason = 'killed' AND ended_at = revoked_at`）は採らない。守りたい場合（監督の一時停止 → 終了を確かめられない → 再起動）では、2.2 の4 で `revoked_at`・`revoke_reason = 'killed'` が先に埋まり、起動の処理は COALESCE なので、条件に当たらないため。メモリの集合（版0.1 の `endUnconfirmedAtBoot`）も持たない。
- 2.3.2 の順11：そのチケットの起動記録のうち、そのチケットの最新の No.22 の遷移の時刻より後に始まったもの（No.22 がなければすべて）に、`operation = 'boot_close_launch'`・`target = 'launch:<id>'` の操作記録が1行でもあれば、再開を拒否し続ける。操作記録は消えないので、再々起動をまたいでも拒否は続く。そのチケットに残る道は取消しだけである（「終了を確認した」のコマンド DQ-15 は先送り。10章）。失効の有無（判子で失効済みか、未失効のまま未終了だったか）は問わない。
- 実際には、一時停止中のチケットに起動中の記録が残るのは、監督の一時停止で終了を確かめられないまま、ハブを止めた場合だけである（`shutdown` の停止の試みの結果は記録されない）。作業中のチケットにも同じ行は残るが、凍結中の作業中のチケットは再開も一時停止もできない（2.7.2）ので、条件に当たっても動きは変わらない。
- 凍結中のチケットを取り消しても、この行のプロセスは、ハブからは止められない（`pgid` は残るが、`shutdown` 後の起動でプロセスが同じものか確かめられないため、`killLaunch` を呼ばない）。2.5 の通知の文で知らせる。

### 2.8 作業クローンの作成の拒否での一時停止（Issue #20 の1点、質問4 A）

対象は、**状態遷移による `work` の予約**（起こす仕事でない予約）の失敗だけとする。起こす仕事の予約（`wakeRequestIds` がある。回答の起動と、wake による `work` の起動）で作業クローンの作成が拒否されたときは、今のまま（通知だけで、チケットは止めない）。理由：回答の起動の失敗でチケット全体を止めると、ほかの枠の起動が残り、2.2 と同じ停止の処理が要るが、回答の起動の失敗は作業の進みを止めないため。

`ensureCloneForLaunch` で、上の対象の予約について `createClone` が失敗、又は先頭が合わない（`clone_head_mismatch`）とき、今の操作記録と同じトランザクションで次を行う。

- 今の通知（「作業クローンの作成に失敗したため…」）の要約を「作業クローンの作成に失敗したため、枠 … の起動を行わず、チケットを一時停止しました（理由：cli_failure。<条件>）。作業クローンの場所：clones/<作業番号>/<枠の場所の名前>。前の試みで残ったものがあれば、ハブ機で片付けてから再開してください」に改め、通知は1件だけにする。固定の句「チケットを一時停止しました（理由：cli_failure」を試験で数える印にする。
- チケットが一時停止・終端でなければ、No.20（`hub_pause@hub`、`pauseReasons: ['cli_failure']`）を実行する。すでに一時停止なら、理由に `cli_failure` を足すだけ。起動記録はまだないので、`pauseForFailure` を、起動記録なしでも呼べる形（引数を起動記録から「枠」と「原因の文」に替えた内部の関数）に分けて使う。
- その枠の `wake_requests` の `pending`・`reserved` を `superseded`（`failure_pause`）にする。

再開の判子で、2.4 により、戻った状態の番の枠（一時停止したのは状態遷移による予約なので、その枠と同じになる）の起動が予約され、作業クローンの作成からやり直される。

作業クローンの場所：起動記録を作る前に失敗するので世代が進まず、やり直しでも**同じ場所**を選ぶ（1章）。起動係は既にある場所へのクローンの作成を拒否する。この Issue では場所の決め方を変えず、**監督が残ったクローンを片付けてから再開する**ことを前提にする（9章 判断7）。Issue #20 の実例（前回の通しで残った `clones/NRK-…`）は、片付けないまま再開すると、もう一度作成が拒否されて一時停止に戻る（害は起動の前の失敗1回分）。表D7-3 の「起動記録に『起動失敗』を残す」は行わない（起動記録を作る前の失敗のため。5章）。

本線の写しへの送付の失敗（`mirror_send_failed`）、起点コミットの決定の失敗、AGENTS.md の検証の失敗は、今のまま（一時停止にしない。10章）。

### 2.9 判子の画面（`src/ui/`）

- API（`uiApiEndpoints` に足す。どれも Cookie 必須）：`GET /api/tickets/:work_no/stamp-check`、`POST /api/stamps/pause`、`POST /api/stamps/resume`、`POST /api/stamps/cancel`。拒否の区分から HTTP 状態への対応は今の `rejectCategoryHttpStatus` のまま。
- `TicketDetailOutput` に `pause: { paused_from_state, reasons } | null` と `frozen: boolean` を足す。
- 画面（`page.ts`）のチケットの詳細に次を足す。
  - 終端・一時停止でないとき：「一時停止」ボタン（理由の入力欄つき）。
  - 終端でないとき：「取消し」ボタン（理由の入力欄、各枠の未コミット差分、確かめのダイアログ）。
  - 一時停止のとき：停止前の状態、停止の理由（`cli_failure`・`supervisor` は「再開の判子で解消扱い」、それ以外は「未解消」と添える。DD-31 の「解消済みかどうか」）、各枠の未コミット差分（あり／なし／不明）、`resume_blockers`、「再開」ボタン。
  - 凍結中のとき：「ハブの再起動の前のチケット（凍結中）」と出す。
- ボタンは、押した時点の `shown_target` を送る。

### 2.10 通知のまとめ

| 出来事 | この Issue で足す通知（宛先 `orchestrator`・`supervisor`、ハブ名義）と、数える印の句 |
|---|---|
| 一時停止の判子 | 1件。「監督の指令で一時停止しました」 |
| 再開の判子 | 1件。「監督の指令で再開しました」 |
| 取消しの判子 | 1件。「監督の指令で取り消しました」 |
| 終了を確かめられない | 1件（今の `killLaunch` のまま）。「プロセス終了確認に失敗」 |
| 作業クローンの作成の拒否 | 1件。「チケットを一時停止しました（理由：cli_failure」 |

既存の通知はそのまま残す：遷移ごとの通知（宛先 `orchestrator`、状態機械）と、一時停止・判子待ちへの遷移での監督への後追いの通知（Issue #16 の 2.2。統括が待っていなければすぐ、待っていれば期限の後に受け取っていなければ1件）。後追いの通知は、統括が待っているかどうかで件数が変わるので、**試験の件数の条件は、上の印の句を要約に含む通知の数で数える**（後追いの通知の文には、これらの句を入れない）。後追いの通知を判子の場合に止める作り込みはしない（監督自身が押した判子の通知が重なるが、害は小さい）。

macOS の通知センターへは出さない（Issue #16 の判断8 のまま）。

---

## 3. 変更するファイル

Issue #17 と製造の時期が重なりうるため、変えるファイルをすべて挙げる。

### 3.1 取決め（`src/contracts/`）

| ファイル | 変える項目 | 影響を受ける箇所 |
|---|---|---|
| `transitions.ts` | `TransitionRow` に任意の `altCommits`。`refine` に1条件 | `transition-table.ts`、`state-machine.ts`、`test/hub/ledger.test.ts` |
| `ui-api.ts` | `StateShownTarget`、`CloneDirtyView`、`StampCheckOutput`、`PauseStampInput`／`Output`、`ResumeStampInput`／`Output`、`CancelStampInput`／`Output`。`TicketDetailOutput` に `pause`・`frozen`。`uiApiEndpoints` に4本 | `src/ui/index.ts`、`page.ts`、`stamps.ts`、`test/ui/` |
| `ports.ts` | `StampService` に `getStampCheck`、`submitPause`、`submitResume`、`submitCancel` | `stamps.ts`、`test/ui/fake-stamp-service.ts` |

`domain.ts`（停止の理由・承認記録の種類）、`ledger-schema.ts`（台帳の版は2のまま）、`launcher.ts`、`mcp-tools.ts` は変えない。

### 3.2 ハブ・画面

| ファイル | 変更 |
|---|---|
| `src/hub/transition-table.ts` | No.20・22 の `altCommits`、No.22・24 の `inFirstScope: true` |
| `src/hub/state-machine.ts` | `altCommits` の照合、`paused_from` の照合、停止の情報の消去 |
| `src/hub/stamps.ts` | 3つの判子と `getStampCheck`。凍結の判定を `freeze.ts` へ。`getTicket` の `pause`・`frozen` |
| `src/hub/jobs.ts` | `stopTicketLaunches` と `stoppingTickets`、鍵の後の `blockedSlots` の見直しと起こす仕事の行の照合（2.6 の5・6）、クローン作成の拒否での一時停止（2.8）、`pauseForFailure` の分割、凍結の判定の置換え（3か所）、判子から読む口（`isSlotBlocked`、`isStopping`、`hasBranchUpdateUnfinished`） |
| `src/hub/operations.ts` | `checkTicketAcceptable` の凍結の判定を `freeze.ts` へ。`OperationContext` に `freeze` を渡す |
| `src/hub/freeze.ts`（新規） | `isTicketFrozen` と型 |
| `src/hub/hub.ts` | `bootTransitionSeq` の取得と受渡し。起動記録を閉じる前の `boot_close_launch` の操作記録（2.7.3。閉じ方そのものは変えない） |
| `src/hub/board.ts` | チケットの詳細を組み立てているなら `pause`・`frozen`（`getTicket` の作り次第。製造で確かめる） |
| `src/hub/wake.ts` | `slotDeliveredInCurrentTurn` を足す（2.4）。`slotOwesDeliverable` は変えない |
| `src/ui/index.ts` | 4本の経路 |
| `src/ui/page.ts` | 2.9 のボタンと表示 |

起動係（`src/launcher/`）、`src/hubgit/launcher-port.ts` は変えない。`clone-status` の既存の口を使うので、監督の起動係の設置し直しは要らない。

### 3.3 テスト

| ファイル | 変更 |
|---|---|
| `test/hub/pause-resume.test.ts`（新規） | B-01〜B-21 |
| `test/hub/fakes.ts` | 起動係の代役に、`cloneStatus` の結果と `createClone` の失敗と `killProcessGroup` の残りを差し替える口（既にあれば使う） |
| `test/hub/ledger.test.ts` | A-04 の `inFirstScope` の一覧に 22・24 を足す（期待値の更新。名前の「13行」も直す） |
| `test/ui/http.test.ts`、`test/ui/fake-stamp-service.ts` | B-22 |
| `test/hubgit/verify-m28.test.ts`（新規。置き場所は既存の m12 の試験に合わせる） | B-23 |

### 3.4 実機の確認スクリプト（`src/hubgit/verify/`）

| 本 | ファイル | 段 |
|---|---|---|
| 共通 | `m28-common.ts`（新規） | 定数（下の表）、段の一覧と名前、結果ファイルの型。`m12-common.ts` のうち、型 `M12State` や定数 `M12`・`M12_FILES` に縛られない関数（`askEnter`、`askYesNo`、`emit`、`emitErr`、`formatOutput`、`tally`、`tallyLine`、`sleep`、`runCommand`、`queryAll`、`queryOne`、`parseM12Args`、`StopError`、`reportStop`。`openLedgerReadOnly` は引数で台帳の場所を渡して使う。`waitUntil` は引数が m12 の型に縛られていなければ使う）は import して使う。`newState`・`readState`・`writeState`・`describeProgress`・`decideStart`・`recordStage` は `M12State` 専用なので、`m28-common.ts` に m28 の型で同じ形のものを作る。`m12-common.ts` は変えない。製造は、import する関数が m12 の定数を読んでいないことを確かめる |
| 1 | `m28-1-prepare.ts` | 段1-1 前提の点検／段1-2 sudo の行の表示と監督の実行の確かめ／段1-3 試験用のリポジトリ・写し・ハブの領域と設定の作成／段1-4 `npm run check` の終了コードの記録 |
| 2 | `m28-2-run.ts` | 段2-1 ハブの起動／段2-2 統括の起動の1行と指示文を示して止まる／段2-3 チケットAの起票の検知／段2-4 設計の納品／段2-5 設計承認の判子を求めて止まる／段2-6 製造の起動（未終了の起動記録と `pgid`）の検知 → 「監督の操作：一時停止の判子」／段2-7 一時停止と、プロセスが消えたことの確かめ（60秒以内）／段2-8 「監督の操作：再開の判子（画面の未コミット差分を確かめる）」→ 新しい起動の検知／段2-9 検収・マージを求めて止まる・完了の検知／段2-10 チケットBの起票と、担当の起動中の検知 → 「監督の操作：取消しの判子」／段2-11 取消しとプロセスの消滅の確かめ、ハブの停止 |
| 3 | `m28-3-check.ts` | 段3-1 J-01〜J-09 の判定／段3-2 集計と結果ファイルへの記録／段3-3 片付け（今回作った物だけ。sudo の要る行は表示だけ） |

定数（#16 の確認と重ならないもの）：

| 項目 | 値 |
|---|---|
| ハブの領域 | `/opt/noraneko-hub-m28` |
| 試験用のリポジトリ | `/opt/noraneko-test-repo-m28` |
| 本線の写し | `/opt/noraneko-work/mirrors/noraneko-test-repo-m28.git`（起動係が許す場所の決まりは m12 と同じ。1本目で点検する） |
| MCP のポート | 47110 |
| 判子の画面のポート | 47111 |
| 結果ファイル | `/opt/noraneko-hub-m28/verify-m28-state.json`（作業番号A・B、各段の状態と時刻、段2-7・2-11 のプロセスの観測、項目ごとの結果） |

- プロセスが消えたことの確かめ：スクリプトが `ps -A -o pgid=`（sudo なし）を読み、起動記録の `pgid` のプロセスが残っていないことを、判子の後60秒の間に2秒ごとに見る。観測の結果と時刻を結果ファイルに残す。
- 流し方・表示・流し直し・sudo・認証情報の扱いは、Issue #16 の設計書 3.5.1〜3.5.3 と同じ（2本目は途中からの再開をしない。`--reset` で作った物だけを消す。共有の領域（`/opt/noraneko-work` の下）で消すのは、今回の本線の写しと、結果ファイルに記録した作業番号の作業クローンだけで、どちらも sudo の行の表示だけにする）。
- 2本目が統括に渡す指示文（`buildOrchestratorInstructions` の m28 版）には、試験のための次の2文を入れる。「チケットAの製造の途中で、監督が一時停止と再開をします。一時停止の通知を受けたら、再開の通知を wait_for_event で待ち、それまで何もしないでください。」「チケットAが完了したら、2件目のチケットB（内容：README に1行足す）を起票し、編成を出してください。Bは監督が取り消します。取消しの通知を受けたら、作業を終えてください。」
- 段2-6 で、製造の起動を検知してから監督が判子を押すまでに起動が終わってしまった（判子の時点で未終了の起動がなかった）場合、段2-7 を不合格として止まる。`--reset` でやり直す。

スクリプトに残る監督の操作：sudo の行、統括の起動と指示文の貼付け、道具の許可、設計承認・一時停止・再開・取消しの判子（合言葉）、マージ。

**スクリプトの製造に AGY を使うか**：推す案は「使わない」（製造は Claude Sonnet の1本で、ハブ側と同じ文脈で作るほうが、台帳の列名・条件名の食い違いが出にくい）。使う利点は、スクリプト4本がハブ側の差分と独立に書けるので並行で進められることだけで、量（ハブ側に比べて小さい）を考えると利点は小さい。レビューには使わない（監督の意向）。

---

## 4. 受け入れ条件

### 4.1 自動（`npm run check` の中のテスト）

実行するコマンド：`npm run check`。合格の条件：終了コード0で、下の各番号に対応するテストが1件以上あり、すべて通ること。各テストの名前に番号（例：`B-01`）を入れる。検収担当は、統括担当が流した `npm run check` の出力（テスト名と ok の行）を証拠に、番号ごとに判定する。

テストは、既存のテストの道具（台帳、起動係の代役、差し替えられる時計）で作る。「通知『…』が1件」は、そのチケットの、宛先に `orchestrator` と `supervisor` を含むハブ名義の `notice` の投稿のうち、要約に 2.10 の印の句を含むものの数で数える（Issue #16 の監督への後追いの通知は、統括が待っているかどうかで出たり出なかったりするので数えない）。

| 番号 | 対応 | 条件（合否の決め方） |
|---|---|---|
| B-01 | 2.1 | 遷移表の `inFirstScope` が真の行が [1,2,4,5,6,8,11,12,13,14,17,20,22,24,29]。No.20 の `altCommits` が `stamp_pause@supervisor`、No.22 が `stamp_resume@supervisor` の1件ずつ。`applyTransition` を No.20 で `stamp_pause@supervisor` で呼ぶと成立し、No.20 で `stamp_resume@supervisor` で呼ぶと例外。No.22 を `paused_from_state` と違う `toState` で呼ぶと例外。No.22 の成立の後、`paused_from_state` が NULL、`pause_reasons_json` が `[]` |
| B-02 | 2.2、2.6 | 製造中で起動中（`pgid` あり、未終了）のチケットに一時停止の判子：応答が `accepted`、`stopping_launch_ids` にその起動。台帳：状態 `paused`、`paused_from_state = 'building'`、理由 `["supervisor"]`、遷移の記録に No.20・操作 `stamp_pause`・`actor_kind = 'supervisor'` の行が1件、承認記録 `pause_command` が1件、その起動の `revoke_reason = 'killed'`。`drainJobs` の後：起動係の代役の `killProcessGroup` がその `pgid` で1回呼ばれ、起動の `end_reason = 'killed'`、理由に `cli_failure` がない、通知「監督の指令で一時停止しました」が1件。統括が待っている場合と待っていない場合の両方で、同じ結果 |
| B-02b | 2.6 の優先 | 一時停止の判子の時点で、①納品で失効済み・未終了の起動は `revoke_reason` が `delivered` のまま、`end_reason` が今のとおり、②期限切れで終了を記録済みの起動は `end_reason = 'timeout'` のまま（`killed` に書き換わらない） |
| B-03 | 2.6 | ①遷移による予約が待ち行列にある（未処理）間、②同じチケットの枠に `wake_requests` の `pending`・`reserved` がある間、に一時停止の判子：`drainJobs` の後、そのチケットの起動記録の数が判子の前と同じ。`wake_requests` の行はすべて `superseded`（`close_reason = 'ticket_not_workable'`）。③起こす仕事の予約がチケットの鍵を待っている間に、一時停止の判子と再開の判子を続けて確定させる：鍵が空いた後、その予約からは起動記録ができず、「起こせませんでした」の監督への通知も出ない。再開による `work` の起動記録は1件 |
| B-04 | 2.6 | 代役の `killProcessGroup` が `remaining > 0` を返す：起動の `ended_at` が NULL のまま、終了確認の失敗の通知（印「プロセス終了確認に失敗」）が1件、再開の判子が `launch_still_running` で拒否。その後、代役でプロセスの終了（終了コード0）を記録させると、再開の判子が `slot_end_unconfirmed` で拒否。別の筋書きで、代役の `killProcessGroup` の応答を止めておき、その間にプロセスの終了の記録を先に届ける：応答を返すまでの間の再開の判子は `stop_in_progress` で拒否、応答（`remaining > 0`）の後の再開の判子は `slot_end_unconfirmed` で拒否 |
| B-05 | 2.2 | 一時停止の判子の拒否：一時停止中 → `already_paused`、`done` → `ticket_terminal`、理由が空 → `invalid_pause_input`、`shown_target` の `last_transition_seq` が古い → `shown_target_stale`。いずれも遷移の記録と承認記録の数が変わらず、操作記録に拒否が1行 |
| B-06 | 2.3.3 | 3つの判子それぞれ：同じ冪等キー・同じ入力で2回呼ぶと、2回目の応答が1回目と同じで、遷移の記録・承認記録・起動記録の数は1回分。同じキーで入力を変えると今の衝突の拒否。さらに、一時停止（キーP）→ 再開 → 新しい製造の起動が未終了、の後にキーPの一時停止を同じ入力で送り直す：控えの応答が返り、`killProcessGroup` は新しい起動に対して呼ばれず、新しい起動の `ended_at` は NULL のまま |
| B-06b | 2.2 の段C | 再開の判子の段B（`clone-status` の問合せ）の間に、代役の中で同じチケットへ取消しを確定させる：再開は `state_not_paused` で拒否され、No.22 の記録はなく、起動記録は増えない |
| B-07 | 2.3、2.4 | 製造中に `cli_failure` で一時停止したチケット（停止の前に製造の納品なし。製造担当に回答のない質問が1件ある）に再開の判子：応答 `accepted`、`launch_scheduled: true`、状態 `building`、遷移の記録に No.22・操作 `stamp_resume` が1件、承認記録 `resume_command` の入力に `shown_clones` と `checked_clones` がある。`drainJobs` の後、製造の枠に起動記録が1件増え、その `purpose = 'work'`、世代が前の最大＋1、識別子のハッシュが前の起動と違う。通知「監督の指令で再開しました」が1件で、要約に「追跡済みファイルの未コミット差分」と「引き継がれません」を含む |
| B-08 | 2.4 | 設計承認待ちで一時停止の判子 → 再開：状態 `awaiting_design_approval`、`launch_scheduled: false`、`drainJobs` の後に起動記録が増えない |
| B-09 | 2.4 | 検収中のチケットで、検収の判定（不合格。差し戻し前の記録だけの段。今の遷移表で状態が `accepting` のまま残る形）を受理した後に一時停止 → 再開：`launch_scheduled: false`、起動記録が増えない。今のコードで、判定の受理の後に `accepting` のまま残る筋書きが作れない場合は、代わりに `slotDeliveredInCurrentTurn` の単体の試験とする：`accepting` へ入った遷移の後に検収の枠の判定の行があり、その後に No.20・No.22 の遷移がある台帳で、真を返す。判定の行がなければ偽 |
| B-10 | 2.3.2 | 再開の拒否の条件名：一時停止でない → `state_not_paused`、遷移の通番が古い → `shown_target_stale`、理由が `["cli_failure","quota"]` → `pause_reason_unresolved`（`detail.reasons` に2つ）、未終了の起動がある → `launch_still_running`。複数に当たる入力（一時停止でなく通番も古い）では、表の順の先のもの（`state_not_paused`）になる |
| B-11 | 2.3.3 | 再開の成立の後、別の冪等キーで再開の判子 → `state_not_paused`。No.22 の記録は1件、起動の増分は1件 |
| B-12 | 2.3.1、2.5 | 代役の `cloneStatus` が `dirty_tracked: true` を返すとき、`stamp-check` の `clones` のその枠が `dirty: true`、再開の判子は `accepted`、通知の要約に「追跡済みファイルの未コミット差分：あり」、承認記録の `checked_clones` のその枠が `true`。`false` のとき「なし」と `false`。`cloneStatus` が失敗を返すとき `dirty: null`、判子は `accepted`、要約に「不明」。クローンの行がない枠は `dirty: null` |
| B-13 | 2.5 | 製造中で起動中のチケットに取消しの判子：状態 `cancelled`、No.24・操作 `stamp_cancel` が1件、承認記録 `cancel` が1件、起動が `killed` で終わり、`clones.discarded_at` が NULL のまま、通知「監督の指令で取り消しました」が1件で要約に「追跡済みファイルの未コミット差分」を含む。`drainJobs` の後に起動記録が増えない。一時停止中のチケットにも取消しの判子が成立する |
| B-14 | 2.5 | 取消しの拒否：`cancelled` → `ticket_terminal`、理由が空 → `invalid_cancel_input`、通番が古い → `shown_target_stale` |
| B-15 | 2.8 | 起動係の代役を、作成したクローンの場所を覚え、既にある場所への作成を拒否するものにする。①前の試みのクローンの場所を代役に占有させた状態で、製造の遷移による予約：起動記録が作られず、状態 `paused`、`paused_from_state = 'building'`、理由 `["cli_failure"]`、No.20・`hub_pause` が1件、通知「チケットを一時停止しました（理由：cli_failure」が1件。②占有を残したまま再開：もう一度同じ場所が選ばれて作成が拒否され、状態が `paused` に戻り、起動記録は0件のまま。③代役の占有を外して（監督の片付けに当たる）再開：製造の起動記録が1件できる。同じ①〜③を設計の枠の予約（状態 `opened`）でも確かめる |
| B-15b | 2.8 | 起こす仕事の予約（回答の起動）でクローンの作成が拒否されたとき：チケットの状態は変わらず、No.20 の記録はなく、今の通知（「作業クローンの作成に失敗したため」）が1件 |
| B-16 | 2.8 | 代役の `createClone` が違う先頭を返す（`clone_head_mismatch`）とき、B-15 の①と同じ結果 |
| B-17 | 2.4.1 | 製造の納品を受理させ（状態 `accepting`）、代役で作業ブランチの更新の完了を止めている間に一時停止の判子：再開の判子は `branch_update_unfinished` で拒否。更新を完了させ、検査の完了を代役で止めている間の再開の判子は `checks_unfinished` で拒否。一時停止中に検査を完了させても、状態は `paused` のまま、遷移の記録と起動記録は増えない。検査の完了の後の再開の判子は `accepted` で、状態 `accepting`、検収の枠の起動記録が1件できる |
| B-18 | 0.4、5章 | 統括の MCP の道具の一覧に、再開（`resume`）・一時停止・取消しの道具がなく（道具の数は今と同じ）、統括の識別子で判子の API（`/api/stamps/*`）は使えない（Cookie なしで 401）。統括から取消しを実行する道がない（AC-039a） |
| B-19 | 2.7 | 一時停止中（`cli_failure`、起動記録はすべて終了済み）のチケットXと、製造中のチケットYを持つ台帳でハブを起動し直す：Xへの再開の判子が `accepted` で、製造の起動記録が1件でき、その起動の識別子で `post_message` が `existing_ticket_frozen` で拒否されない。Yへの `post_message` は今のとおり `existing_ticket_frozen`。もう一度ハブを起動し直すと、X（一時停止中でない）への `post_message` が `existing_ticket_frozen` |
| B-20 | 2.7.2 | 再起動の前の、一時停止でない（製造中の）チケット：再開の判子 → `existing_ticket_frozen`、一時停止の判子 → `existing_ticket_frozen`、取消しの判子 → `accepted`（状態 `cancelled`） |
| B-21 | 2.7.3 | ①製造の起動中に一時停止の判子 → 代役の `killProcessGroup` が `remaining > 0`（起動記録は `ended_at` が NULL、`revoke_reason = 'killed'`）→ 同じ台帳でハブを起動し直す：`operation_log` に `operation = 'boot_close_launch'`・`target = 'launch:<その起動の id>'` の行が1行でき、再開の判子が `end_unconfirmed_before_restart` で拒否。もう一度ハブを起動し直しても同じく拒否（操作記録は増えない）。取消しの判子は `accepted` で、通知の要約に「ハブからは止められません」を含む。②判子を経ずに、未失効・未終了の起動記録を持つ一時停止中（`cli_failure`）のチケットの台帳を作ってハブを起動し直す：①と同じく操作記録ができ、再開が `end_unconfirmed_before_restart` で拒否。③終了が記録済みで未失効だった起動記録だけを持つ一時停止中のチケット：操作記録はできず、再開は `accepted` |
| B-22 | 2.9 | 判子の画面の HTTP：4本の API が、Cookie なしで 401、Cookie ありで判子のサービスへ渡り、拒否の区分に応じた状態コードを返す。`GET /api/tickets/:work_no` の応答に `pause` と `frozen` がある |
| B-23 | 3.4 | 確認スクリプト4本が型検査と lint を通る。実機なしで確かめられる部分：①結果ファイルの読み書きと、前の流しが終わっていないときの停止（終了コード1）と `--reset`、②集計、③出力に試験用の領域の外の絶対パス（実行時のホームディレクトリの値を含む）が出ない（決め方は m12 の試験 A-24③ と同じ：出力に現れる絶対パスが `/opt/noraneko-` で始まるものと `/bin/zsh` だけ）、④ソースに `sudo` を最初の引数にする `spawn`・`exec` 系の呼出しがない、⑤`m28-common.ts` の領域・本線の写し・ポートの値が、`m12-common.ts` の `M12` のどの値とも等しくない |
| B-24 | 全体 | 既存のテストがすべて通る（`npm run check` の終了コード0に含む） |

### 4.2 実機（監督の操作）

監督は、リポジトリの根（この Issue のブランチを取り出し、`npm ci` を済ませたもの）で、次の3本を順に流す。スクリプトが「監督の操作：…」と示した所でだけ、示された操作をして Enter を押す。

```sh
node src/hubgit/verify/m28-1-prepare.ts
```
```sh
node src/hubgit/verify/m28-2-run.ts
```
```sh
node src/hubgit/verify/m28-3-check.ts
```

3本目は、2本目が結果ファイルに保存した作業番号A・B（2本目の開始の後に統括が起票したもの）について判定する。

| 番号 | 合格の条件 |
|---|---|
| J-01 | チケットAの遷移の記録に、No.20・操作 `stamp_pause`・`actor_kind = 'supervisor'`・`from_state = 'building'` の行が1件以上あり、同じ時刻の承認記録 `pause_command` がある |
| J-02 | J-01 の遷移の時刻に未終了だったAの製造の起動記録 L1 があり（`started_at` < 遷移の時刻、かつ `ended_at` が NULL 又は遷移の時刻以上）、L1 の `end_reason = 'killed'`、`ended_at` が遷移の時刻から60秒以内 |
| J-03 | 結果ファイルの段2-7 の観測：L1 の `pgid` のプロセスが、判子の後60秒以内に0件になった |
| J-04 | Aの遷移の記録に、J-01 の後の No.22・操作 `stamp_resume`・`to_state = 'building'` の行があり、承認記録 `resume_command` の入力の `checked_clones` の製造の枠の `dirty` が `true` 又は `false`（`null` は不合格）。かつ、その後の「監督の指令で再開しました」の通知の要約の製造の枠の語が、`true` なら「あり」、`false` なら「なし」で、承認記録の値と一致する |
| J-05 | Aの製造の枠に、J-04 の遷移より後に始まった起動記録 L2 があり、`purpose = 'work'`、世代が L1 より大きく、`revoke_reason = 'delivered'` |
| J-06 | Aの状態が `done` |
| J-07 | Bの遷移の記録に No.24・操作 `stamp_cancel` の行があり、Bの状態が `cancelled`、承認記録 `cancel` がある。取消しの時刻に未終了だったBの起動記録 L3 があり、`end_reason = 'killed'` |
| J-08 | 結果ファイルの段2-11 の観測：L3 の `pgid` のプロセスが、判子の後60秒以内に0件になった。かつ、Bに取消しの時刻より後に始まった起動記録が0件 |
| J-09 | 参考の値（合否を付けない）：A・Bそれぞれの、宛先に `supervisor` を含むハブ名義の通知の件数 |

J-01〜J-08 がすべて合格のとき、Issue の条件の1つ目・3つ目と、A-14e（監督の経路）を実機で満たしたものとする。2つ目（理由が解けていないときの拒否）、障害での一時停止からの再開、作業クローンの作成の拒否（#20）、再起動の後の再開（質問5 B）は、実機では確かめない（障害や再起動をわざと起こすことになり、質問6 A の決定による）。自動の B-10、B-15、B-19〜B-21 で確かめる。検収担当は、3本の結果ファイルと集計の表示を読んで J-01〜J-09 を記録する。

---

## 5. 基本設計書・要件定義書とのずれ

| 箇所 | 基本設計書・要件 | この設計 | 扱い |
|---|---|---|---|
| 3.4.4 再開、表D3-9「再開」、BR-016「再開時は対象版を再照合」、表4-4 No.22 の条件 | 停止の理由がすべて解消、外部操作の照合（PR-219）、対象版の再照合（失効なら No.23） | 理由が `cli_failure`・`supervisor` だけなら判子を解消の申告とする。照合と再照合はしない | 質問2 A による、今回の未充足。要件は改めない（10章で後に作る） |
| REQ-023、表4-5「一時停止／再開」、PR-214、AC-040b | 統括担当は表内切替えの後に再開する。統括担当は再開と取消しの提案を行う（resume、propose） | 統括の再開も、取消しの提案も作らない | 質問1 A による、**今回の未充足**（REQ-023 のうち統括の再開・提案、AC-040b）。統括から取消しを実行できないこと（AC-039a）は満たす（B-18） |
| 表D3-9「取消し」、BR-028、AC-030 | 取消しで作業クローンの破棄を予約。未コミット差分があれば破棄せず通知 | 破棄しない。差分の有無を通知に書くだけ。本線の写しの参照も消さない | 質問3 A による未充足（差分のないクローンも残る） |
| 表8-1・表D7-3「再開時は作業クローンの状態（未コミット差分）を確認」 | 未コミット差分 | 起動係の `clone-status` の `dirty_tracked`（追跡済みファイルの差分）だけを見る。未追跡のファイルは見ない | 起動係を変えないため。画面と通知の語を「追跡済みファイルの未コミット差分」にして、見ていない範囲を明示する |
| 表D7-3「CLIの起動の失敗」 | 起動記録に「起動失敗」を残し、一時停止 | 作業クローンの作成の拒否は、起動記録を作る前の失敗なので、起動記録を作らない。操作記録（`create_clone`）と通知で残し、一時停止にする | 起動記録を作るには、クローンの行なしの起動記録（`clone_id` が NOT NULL）を許す台帳の変更が要るため。2.8 |
| 表D7-3「ハブの異常終了」、PR-219 | 再起動のとき作業中のチケットを一時停止（理由 `hub_restart`）にし、照合する | 段階1の凍結のまま。一時停止中だったものだけ再開の判子を通す | 質問5 B。段階1の凍結（11章）の部分的な緩め |
| 表D7-3「プロセスの終了を確かめられない」 | 監督のハブ機上のコマンドで「終了を確認した」と記録すると解ける（DQ-15） | コマンドは作らない。その間の再開は拒否。再起動のときに閉じた起動記録が残るチケットは、取消しだけができる | 10章 |
| 表D3-9 の判子の照合 | PIN の照合（PR-102） | 合言葉のログイン（今の判子の画面のまま） | 既存の形のまま |
| 表D3-9「一時停止」の判断 | 一時停止・終端の状態でない | 同じ。凍結中も拒否 | 2.7.2 |

要件定義書の改訂は要らない（上の未充足は、要件の文と食い違う決まりを足すものではなく、今回作る範囲を絞ったもので、後の Issue で満たす前提であるため）。

## 6. 基本設計書の直す箇所（案。【設計案】を確定扱いにしない）

| 箇所 | 直し（文案） |
|---|---|
| 3.4.4 の「再開するとき」の後 | 「【設計案】Issue 28 の範囲では、停止の理由が CLI障害と監督の指令だけの場合、監督の再開の判子を、理由の解消の申告として扱う。外部操作の照合と対象版の再照合は、まだ行わない。」 |
| 表D3-9「再開」の判断の欄 | 「3.4.4 のとおり（Issue 28 の範囲は 3.4.4 の注記）。チケットの起動が終わっていない、停止の処理中、終了未確認の枠がある、納品の後処理が終わっていない、のいずれかなら拒否する」 |
| 表D3-9「取消し」の結果の欄の後 | 「【設計案】作業クローンの破棄の予約は、Issue 28 の範囲では行わない（通知に追跡済みファイルの未コミット差分の有無を書く）」 |
| 表D7-3「CLIの起動の失敗」 | 「【設計案】作業クローンを作れない場合は、起動記録を作る前の失敗なので、起動記録を残さず、操作記録と通知で残す（Issue 28）」を注記する |
| 11章 Z-13 の行 | 「Issue 28 で、作業クローンを作れない場合（状態遷移による起動の予約に限る）を一時停止とし、再開の判子でやり直せるようにした。残ったクローンの片付けは監督が行う」 |
| 11章（新しい行） | 「段階1の凍結（再起動の前のチケット）のうち、一時停止中のものは、監督の再開の判子で凍結から外す。取消しの判子は凍結中にも通す（Issue 28）」 |
| 表D3-6 の下の取決め（2.6.2 相当）の「killed」 | 「監督の一時停止・取消しの判子による終了を含む」と明記 |

---

## 7. 安全と費用

- 判子3つは、合言葉のログインの後だけ通り、承認記録の連鎖に残る。
- 一時停止・取消しは、停止の処理中と、プロセスの終了を確かめられないとき、再開を拒否する（2.3.2 の順8〜11）。残ったプロセスの識別子は失効済みなので、ハブを呼べない（表D7-3 の考え方のまま）。
- 再開を判子の申告で通すので、原因が直っていなければ、次の起動がまた障害になって一時停止に戻る。害は起動1回分の費用（質問2 A の理由）。
- 確認スクリプトは sudo を実行せず、認証情報を読まない（B-23）。

## 8. 質問5 B の量の見立て

B のために足すもの：`freeze.ts`（判定1つ、30〜50行）、判定の置換え6か所（各数行。うち `runMergeCheckBody` は SQL の条件の書換え）、`hub.ts` の `bootTransitionSeq` の読出しと受渡し、2.3.2 の順4・11 の分岐（順11 は操作記録の問合せ1つ、`hub.ts` の起動の処理で操作記録を足す数行）、2.7.2 の判子ごとの分岐、テスト3本（B-19〜B-21）。製品のコードで150行前後、テストで150〜250行の見込み（版0.1 から大きくは変わらない。メモリの集合をやめた分と、順11 の再々起動の試験を足した分で相殺）。

版0.2 で A の側が増えた（停止の処理中の印、鍵の後の見直し、起こす仕事の行の照合、段A〜Dの処理の順、納品の後処理の拒否、`slotDeliveredInCurrentTurn`、試験の追加）。A は製品のコードで1100〜1500行、テストで1000〜1400行の見込みとし、B を足した全体は A のおよそ1.1〜1.15倍で、ヒアリングの見込み（1.2〜1.3倍）を超えない。台帳の版を変えず、起動係にも触れない。

量が膨らんだ場合の切り分け（9章 判断4）：B-19〜B-21 と `freeze.ts` を別の Issue に回し、この Issue は凍結中は再開を拒否する形で閉じる。切り分けの境目は `freeze.ts` の導入の有無だけで、ほかの部分は影響を受けない。ただし、質問5 は監督が B と決めた（「5だけBで進める」）ので、B を外すのは**範囲の変更**であり、設計担当・統括担当の判断ではできない。監督の決定を取り直す。

## 9. 監督の判断を要する点

| 番号 | 点 | 推す案 | ほかの案 |
|---|---|---|---|
| 判断1 | 遷移表に監督の経路を足す形（2.1） | 取決めに任意の `altCommits` を足し、No.20・22 に監督の判子を足す（表の31行と各行の commit が1つの決まりは保つ） | No.20・22 の `steps` の commit を監督の判子に置き換える（No.20 の `hub_pause` が使えなくなるので、取れない）。又は、遷移表を通さずに状態機械に例外を書く（表と実装がずれる） |
| 判断2 | 凍結中のチケットに取消しの判子を通すか（2.7.2） | 通す（終端にするだけで害が小さく、再起動の後の #20 の「起票し直す道」になる。再起動の前のプロセスは止められないことを通知に書く） | 通さない（凍結は凍結のまま。再起動の後の残りは台帳の作り直しで片付ける） |
| 判断3 | 凍結中の作業中のチケットに一時停止の判子を通すか | 通さない（通すと「一時停止 → 再開」で、凍結中のどのチケットでも解けてしまい、質問5 B の範囲を超える） | 通す（凍結の実質的な撤廃。PR-219 の照合なしで再開することになる） |
| 判断4 | 質問5 B の切り分け（8章） | 切り分けない（見込みは1.1〜1.15倍） | 製造で量が見込みを大きく超えたら、監督に範囲の変更を求め、`freeze.ts` と B-19〜B-21 を別の Issue に回す |
| 判断5 | 再開のとき、前の作業クローンの未コミット差分を引き継がない（2.3.2） | 引き継がない（今の D-2 のまま、作業ブランチの先頭から作る。通知に明記） | 前の作業クローンを使い回して起動する（起動係のクローンの扱いと D-2 を変えることになり、起動係の設置し直しが要りうる） |
| 判断6 | スクリプトの製造に AGY を使うか（3.4） | 使わない | スクリプト4本だけ AGY に作らせ、並行で進める |
| 判断7 | クローン作成の拒否の後の再開で、同じ場所を選ぶ（2.8） | 場所の決め方を変えない。監督が残ったクローンを片付けてから再開する（通知に場所と片付けの旨を書く）。片付けないで再開すると、もう一度一時停止に戻る | やり直しのたびに別の場所を選ぶ（例：場所の名前に試みの番号を足す）。起動係は変えずに済む見込みだが、起動係が許す名前の形を確かめる必要があり、残ったクローンは片付けられないまま増える |
| 判断8 | 回答の起動（起こす仕事）でのクローン作成の拒否（2.8） | 一時停止にしない（今のまま通知だけ） | 一時停止にし、2.2 と同じ失効・予約の取消し・停止を行う（ほかの枠で起動中の担当も止まる） |
| 判断9 | 納品の後処理の途中で止めた場合（2.4.1） | 終わるまで再開を拒否する。作業ブランチの更新の失敗、又は検査の途中でのハブの再起動では、取消しだけができる | 再開のときに、作業ブランチの更新・検査をやり直す処理を作る（量が増える） |
| 判断10 | 監督の判子の後の、監督への後追いの通知（2.10） | そのまま残す（判子の通知と重なることがある） | 監督の判子による一時停止では、後追いの通知を出さない（`state-machine.ts`・`events.ts` に分岐を足す） |

## 10. 先送り（残したこと）

- 統括の MCP `resume`（表内切替え PR-215 の後）と、統括の取消しの提案（propose）。REQ-023 のうちこの部分と AC-040b は今回の未充足。
- 停止の理由の解消の確かめ（利用枠、認証切れなどを起動係へ問い合わせる。質問2 の B）。今のコードはそれらの理由を入れない。
- 対象版の再照合と No.23 への移り（BR-016、PR-217）、外部操作の照合（PR-219）。
- 取消しでの作業クローンの破棄と、本線の写しの参照の削除（BR-028、AC-030）。
- 「終了を確認した」を記録するハブ機上のコマンド（DQ-15）。それまでは、終了未確認の枠の再開は拒否のまま。再起動のときに閉じた起動記録（2.7.3）が残るチケットは、取消しだけができる。
- **残る穴**：終了が記録された後に `blockedSlots`（メモリ）だけで止めていた枠は、ハブの再起動で `blockedSlots` が消え、2.7.3 の条件にも当たらないため、再開が通る。個人用の規模なので潰さない。`blockedSlots` を台帳に持つことと併せて先送り。
- 作業ブランチの更新の失敗・検査の途中での再起動の後に、再開できるようにすること（今は取消しだけ。2.4.1）。
- クローン作成の拒否の後の、場所の決め方の変更（判断7 のほかの案）と、残ったクローンの自動の片付け。
- 本線の写しへの送付の失敗、起点コミットの決定の失敗、AGENTS.md の検証の失敗、起こす仕事の予約でのクローン作成の拒否を一時停止に移すこと（今は通知だけ）。
- 未追跡のファイルの差分の表示（起動係の変更が要る）。
- 遷移の記録（DT-04）の `from_paused_json`・`to_paused_json` を埋めること。
- 再起動のときに作業中のチケットを一時停止（理由 `hub_restart`）にする、表D7-3 どおりの扱い（凍結の撤廃）。
- 一時停止中・取消しの後に届いた回答などで、起動を予約しなかったことを監督へ知らせる表示の作り込み。

## レビューの反映（版0.2）

| 指摘 | 重大度（統括の評価） | 対応 |
|---|---|---|
| 1 終了未確認が再々起動で消える | P1 | 直した。2.7.3 で、ハブの起動の処理が閉じる前の未終了の起動ごとに操作記録 `boot_close_launch` を残し、それで見分けて再開を拒否し続ける（版0.2 の途中の案の、起動記録の列の組合せによる条件は、判子で失効済みの行に当たらないため改めた。統括担当の確認による）。メモリの集合をやめた。残る道は取消しだけ。取消しで再起動の前のプロセスは止められないことを 2.5 の通知に書いた。`blockedSlots` だけの場合の穴は10章。B-21 |
| 2 停止の処理中に再開が通る | P1 | 直した。2.6 の `stoppingTickets` と 2.3.2 の順8 `stop_in_progress`。鍵の後の `blockedSlots` の見直し（2.6 の5）。B-04 |
| 3 鍵待ちの起こす仕事の予約 | P2 | 直した。2.6 の6（`wake_superseded`）。遷移による予約は `transition_changed` で止まるので対象外。B-03 |
| 4 再開の後の `slotOwesDeliverable` | P1 | 直した。2.4 で `slotDeliveredInCurrentTurn` を足し、No.22 を除いた遷移で番を決める。回答のない質問は見ない。B-07、B-09 |
| 5 製造の納品は受理と同時に検収中へ | P1 | 直した。2.4.1 で、作業ブランチの更新中・失敗・検査中・検査の途中の再起動の扱いを決めた（拒否に倒す）。2.3.2 の順12・13。B-09、B-17、B-19 を作れる筋書きに直した。判断9 |
| 6 停止と、失効済み・期限切れとの重なり | P2 | 直した。2.6 の「止める処理と、ほかの終わり方が重なったときの優先」。B-02b |
| 7 クローン作成の拒否の後の再開で同じ場所 | P1 | (a) を採った。2.8、判断7。B-15 を、場所を覚える代役で、原因が残る場合と解けた場合に直した。起動記録を作らない点は5章 |
| 8 回答の起動のクローン作成の失敗 | P1 | (a) を採った。2.8 の対象を状態遷移による `work` の予約に限る。判断8。B-15b |
| 9 冪等の順、確定での見直し、控えの応答 | P2 | 直した。2.2 の段A〜D、2.3.3。B-06、B-06b |
| 10 監督への後追いの通知と件数 | P1 | 直した。2.10 で、試験は印の句を含む通知の数で数えると決めた。後追いの通知は残す（判断10）。B-02、B-07、B-13、B-15 |
| 11 `dirty_tracked` は追跡済みファイルだけ | P2 | 直した。2.3.1 の語、5章。J-04 を、取得した「あり」「なし」が承認記録と通知で一致することに直した |
| 12 `decideStart` は m12 専用 | P2（一部真） | 直した。3.4 で使い回す関数の一覧を実物で直した。B-23③ の決め方を m12 の A-24③ と同じと明記した |
| 13 統括の再開・提案の未充足 | P2 | 直した。5章で今回の未充足とした。8章・判断4 で、B を外すのは監督による範囲の変更と明記した。B-18 に AC-039a を足した |
