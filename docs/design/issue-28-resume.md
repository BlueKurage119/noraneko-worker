# Issue 28 設計書　一時停止からの再開（A-14e と Issue #20 の一部を含む）

状態：実装済み（PR #32 で `main` へマージ、2026-12-11）。実機の確認は未実施。基本設計書へ移す内容は、基本設計書の側では【設計案】の印のままとする。

| 版 | 日付 | 内容 |
|---|---|---|
| 0.1 | 2026-12-11 | 初版。監督の決定（2026-12-10、2026-12-11）を反映 |
| 0.2 | 2026-12-11 | 設計書の独立レビュー（Codex GPT Sol）の指摘のうち、統括担当が真と評価した13件を反映（末尾「レビューの反映（版0.2）」） |
| 0.3 | 2026-12-11 | 監督の条件つきの設計承認（2026-12-11）を記録した。条件2・3 に合わせて 3.4 に実機の題材と編成を書いた。#16 の確認スクリプトの通しで起きた不具合3つを踏まない形を 3.4.1 に書き、B-23 に⑥〜⑧を足した。2.2〜2.7 と B-02〜B-21 は変えていない（条件1 の再レビュー中） |
| 0.4 | 2026-12-11 | 監督の伝達（2026-12-11）により、実機の検収の編成を Copilot 経由の Gemini（`GeminiAPI/gemini-4-neon`、提供元 google。監督の決定）に替えた（3.4、0.2） |
| 0.5 | 2026-12-11 | 確認スクリプトを、Issue #30 で監督が承認した形（軽い点検と片付け、sudo の行の空行区切り、試験用の固定の合言葉、控えの名前の統一と sha256、`--reset` の前のハブの停止の確かめ、共通の部品）に揃えた（3.4、3.4.1、3.4.2、B-23、0.2） |
| 0.6 | 2026-12-11 | 承認待ちの変更の案を末尾に足した（監督の承認待ち。本文は書き換えていない）。あわせて、Issue #30 で確定した控えの名前 `.bak-verify` を 3.4.1 に入れた |
| 0.7 | 2026-12-11 | Issue #30（PR #31、`2618212`）の共通の部品の名前を、写しで確かめて 3.4・3.4.1・3.4.2・B-23 に入れた。`m28Layout` と `M28State` の包みを決めた |
| 0.8 | 2026-12-11 | C-1〜C-3b の監督の承認（2026-12-11）を記録し、本文へ反映した。B-05b を足した。末尾に「実装の独立レビューの指摘による補足」を足し、直さなかった指摘を10章に足した |
| 0.9 | 2026-12-11 | 承認待ちの変更の案 D-1〜D-3 を末尾に足した（本文は書き換えていない）。記録の訂正：3.4 の検収のモデルの別名、3.4.1 の残りの行を共通の部品の行に、10章から R-12 を外して補足へ、2回目の実装レビューの扱いを補足に足した |
| 0.10 | 2026-12-11 | 2回目の実装レビューの表に直しのコミット（`64e346b`、`2f847ad`）と中身を埋めた。承認待ちの D-4（J-05）を足した。版0.9 で承認を経ずに直した記録の訂正2点を明記した |
| 1.0 | 2026-12-11 | 監督の承認（2026-12-11「すべて案のとおり」）を記録し、D-1〜D-4 を本文へ反映した。検収の結果の節を足した。起票された Issue（#33〜#36）を書き足した。状態を実装済みにした（確定の版の意味ではない） |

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
| 2026-12-11。設計承認（首席統括担当の中継。首席が、設計書の要点、レビューの結果、判断1〜10 と推す案、今回の未充足、首席の足したい点3つを示し、「判断1〜10 を推す案のとおりとし、上の3点を条件にして、設計を承認しますか？」と尋ねたことへの答え） | 「条件つきで承認」 | 判断1〜10 はすべて推す案のとおり。下の条件3つを満たすことを前提に、設計を承認する |
| 2026-12-11。首席統括担当の中継（監督の伝達） | 「両方の作業に伝達です。CopilotでClaudeを使っているところがありますが、従量課金なのでClaudeはサブスク枠が使えるClaude Codeで呼んでほしいです。Geminiはクレジットが余っているので、Copilotから呼んでもいいです（AGYの週間枠温存にもなります）。ご検討ください。」監督が貼った Copilot の登録の抜粋：`{ "id": "gemini-4-carbon", "provider": "GeminiAPI" }, { "id": "gemini-4-neon", "provider": "GeminiAPI" }, { "id": "gemini-4-hydrogen", "provider": "GeminiAPI" }`。「elementは元素名（例: Hydrogen）です。」「全部小文字です。」 | Claude のモデルは Copilot 経由で呼ばず、Claude Code で呼ぶ。Gemini は Copilot 経由で呼んでよい。実機の検収の編成を、Copilot 経由の Gemini に替えた（3.4）。構成名は「provider/id」の形とする（首席統括担当の読み） |
| 2026-12-11。首席統括担当の中継（首席が「検収には `GeminiAPI/gemini-4-carbon` を使わせます。軽いほうがよければ neon か hydrogen に替えます」と伝えたことへの答え） | 「検収はNeon・製造で使うならHydrogen希望です。」 | 実機の検収は copilot＋`GeminiAPI/gemini-4-neon`（監督の決定）。製造に Gemini を使う場合は `GeminiAPI/gemini-4-hydrogen` だが、「使うなら」なので、製造を Gemini に替える指示ではない。実機の製造は codex のまま（製造も検収も提供元 google にすると、独立性の判定に通らない） |
| 2026-12-11。首席統括担当の中継（Issue #30 についての監督の言葉。#30 の設計は「条件つきで承認」。#30 を先に終え、`m28-*` はその共通の部品を使う） | 1「今のところ実運用では使っていないので、特に問題にはならないと思います。確認の上消してしまうのはどうでしょうか？」 2「sudoするコマンドは、一行ずつ空けてもらえるとコピペしやすいです。」 3「可能ならば合言葉を試験用に固定にするか（noraneko1211のように単語＋今日の日付とか？）、起動後に表示されると楽になります。」 | 1：共有の領域の点検と片付けを軽い形にする（残りがあれば表示して、確認の上で全部を消す行を示す。今回作った物の見分けはしない）。2：sudo の行を空行で区切る。3：合言葉を試験用に固定する。m28 も #30 と同じ形にする（3.4.1） |
| 2026-12-11。首席統括担当の中継（首席が「1. PR #31 のマージ：マージしてから実機で確かめる順でよいですか。マージは監督がなさいますか、私がしますか。」「2. 設計書の文の直し C-1〜C-3b：推す案のとおりで承認し、この変更の独立レビューは省いてよいですか。」と並べて尋ねたことへの答え） | 「承認のみ、マージは自分で」 | C-1〜C-3b は推す案のとおりで承認。この変更の独立レビューは省く。PR #31 のマージは監督が行う |
| 2026-12-11。首席統括担当の中継（首席が3つを並べて尋ねたことへの答え。2つ目「#28 の設計書の文の直し D-1〜D-4 を承認し、訂正2か所を追認しますか。」、3つ目「先にお伝えした起票3本（起動係の口が停止の結果を捨てる件、たまに落ちる試験、#28 の先送りのまとめ）を起こしてよいですか。」） | 「すべて案のとおり」 | D-1〜D-4 は推す案のとおりで承認。版0.9 で承認を経ずに直した本文2か所は追認。PR #32 は監督がマージした（`main` の `9f5cc77`） |

承認の条件（首席が監督に示した文のまま）：

1. 再レビューを1回：P1 の直しが7件あり、うち1件は直しが一度誤っていた。プロセスの停止と競合の部分（2.2〜2.7）に限って、Codex GPT Sol に1回だけ見せる。
2. 実機で製造が先に終わる心配：段2-6 は、製造が動いている間に監督が一時停止の判子を押す作り。題材が小さいと、押す前に製造が終わり、不合格で流し直しになる。題材を、製造に数分かかるものにする。
3. 実機の編成：試験の中で製造（と設計・検収）を担う CLI が、設計書に書かれていない。書く。

条件2・3 は 3.4 に書いた。条件1 の再レビュー（Codex GPT Sol、2.2〜2.7 に限る、1回）を行い、統括担当が真と評価した8件を反映した（末尾「再レビューの反映（版0.3）」）。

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
2. 監督名義の `command` の投稿（宛先 `orchestrator`、要約「一時停止：<理由>」。理由は先頭から200字までとし、超える分は切って末尾に「…」を付ける。理由の全文は承認記録の入力に残る）。
3. No.20 を `stamp_pause@supervisor` で実行（`pauseReasons: ['supervisor']`、証拠は承認記録）。
4. そのチケットの未失効（`revoked_at IS NULL`）の起動記録をすべて失効させる（`revoked_at = now`、`revoke_reason = 'killed'`）。納品・判定ですでに失効した行、すでに終了を記録した行の `revoke_reason`・`end_reason` は書き換えない（2.6 の優先順）。
5. そのチケットの枠の `wake_requests` のうち `pending`・`reserved` を `superseded`（`ticket_not_workable`）にする。
6. 統括担当と監督へのハブ名義の通知（宛先 `orchestrator`・`supervisor`、要約は「作業番号 <作業番号>：」に続けて固定の句「監督の指令で一時停止しました」を置く。例「作業番号 …：監督の指令で一時停止しました（理由：supervisor）。止める起動：#…」。固定の句を、試験で数える印にする。2.10）。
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
| 7 | 停止の理由に `cli_failure`・`supervisor` 以外がある（質問2 A） | `precondition`／`pause_reason_unresolved`。操作記録（`operation_log`）の `detail.reasons` に今の理由の一覧を残し、応答のメッセージにも理由を書く。応答の型は変えない |
| 8 | そのチケットが「停止の処理中」（2.6 の印がある） | `precondition`／`stop_in_progress` |
| 9 | そのチケットに、終了していない起動記録（`ended_at IS NULL`）がある | `precondition`／`launch_still_running` |
| 10 | そのチケットの枠が「終了未確認」で止められている（`blockedSlots`） | `precondition`／`slot_end_unconfirmed` |
| 11 | そのチケットに「ハブの起動のときに閉じられた起動記録」（2.7.3）がある | `precondition`／`end_unconfirmed_before_restart` |
| 12 | 作業ブランチの更新が失敗のまま（`failedBranchUpdates` にチケットがある）。処理中（`pendingBranchUpdates`）も条件に含めるが、処理中はチケットの鍵が取られているので、一時停止の後は順8 に先に当たる（2.4.1） | `precondition`／`branch_update_unfinished` |
| 13 | 戻る状態が `accepting` で、最新の製造の納品の版（`deliveries` の製造の枠の最新の受理済みの納品のコミット）について、判定に使える検査の結果（`check_runs` の `ended_at IS NOT NULL AND all_required_ok IS NOT NULL`。`submit_verdict` の照合（`operations.ts` 1657行付近）と同じ条件）がない。又は、そのチケットに終わっていない検査（`ended_at IS NULL`）がある。検査の不合格（`all_required_ok = 0`）は通す | `precondition`／`checks_unfinished` |

順12・13 は、納品の後処理の途中で一時停止した場合と、その後処理が終わらないまま残った場合の扱いである（2.4.1）。

成立のとき、1つのトランザクション（2.2 の段C）で次を行う。

1. 承認記録（種類 `resume_command`。入力に `shown_clones` を含む）を追記する。
2. 監督名義の `command` の投稿（宛先 `orchestrator`、要約「再開」）。
3. No.22 を `stamp_resume@supervisor` で実行（`toState = paused_from_state`）。停止の情報は 2.1 により消える。
4. 統括担当と監督へのハブ名義の通知。要約は「作業番号 <作業番号>：」に続けて固定の句「監督の指令で再開しました」を置き、戻った状態、各枠の追跡済みファイルの未コミット差分（「あり」「なし」「不明」。`shown_clones` ではなく、2.2 の段Bで問い合わせた値）、起動を予約したかどうかを入れる。段Bの値は、承認記録の入力にも `checked_clones` として残す（通知と承認記録の値が同じになる。J-04）。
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
- 最新の編成表にその枠がない、又はその枠が「その状態の番で、すでに納品・判定を受理されている」なら起動しない。この判定には `slotOwesDeliverable` をそのまま使わない（再開の後は「今の状態へ入った最新の遷移」が No.22 になり、停止の前に受理した納品・判定が見えなくなるため）。`wake.ts` に `slotDeliveredInCurrentTurn(db, ticket, slot)` を足し、「今の状態へ入った遷移」を `transition_no <> 22` の遷移のうち `to_state` が今の状態の最新のもの（一時停止の前にその状態へ入った遷移）として、その時刻以後（同じ時刻を含む。`>=`。今の `slotOwesDeliverable` と同じ比べ方）の受理済みの納品（検収の枠は判定）の有無を見る。回答のない質問は見ない（監督の再開を、続けてよいという指令として扱う。起動の指示は `work` のままで、盤面を読めば質問と回答が分かる）。`slotOwesDeliverable` 自体は変えない。
- 予約：`purpose: 'work'`、`triggerSeq` = No.22 の遷移の通番、`expectedMaxGen` = その枠の今の世代の最大値、`rosterVersion` = 最新の編成表の版、`wakeRequestIds` なし。種別の決め方は Issue #16 の 2.5.1（遷移による起動はすべて `work`）のまま。
- 起動の前の確かめ（`checkLaunchPreconditions`）は今のまま通る（世代は最大値＋1、識別子は新しく発行される。BR-057 の「一時停止からの再開による再起動」での世代の前進）。

#### 2.4.1 納品の後処理の途中で止めた場合

製造の納品は受理と同時に No.8 で `accepting` へ移り、作業ブランチの更新と検査が後に続く（1章）。一時停止が、その途中に入った場合は次のとおりとする。作り込みを避け、終わるのを待つ（拒否する）側に倒す。

| 一時停止の時点 | 再開の判子 | 再開の後 |
|---|---|---|
| 作業ブランチの更新中・検査中（`scheduleAdvanceWorkBranch` は更新の前にチケットの鍵を取り、検査が終わるまで放さない。`jobs.ts` 352〜430行付近） | `stopTicketLaunches` が同じ鍵を待つので、後処理が終わり停止の処理が終わるまで、順8 `stop_in_progress` で拒否 | 後処理が終わった後の再開は、戻る状態 `accepting` で、順13 の検査の結果があれば検収の枠の起動を予約する（2.4） |
| 作業ブランチの更新が失敗のまま（`failedBranchUpdates`） | `branch_update_unfinished` で拒否し続ける。残る道は取消しだけ（10章） | ― |
| 検査の基盤の失敗（`ended_at` は埋まり `all_required_ok` が NULL）、検査の行を作る前のハブの停止（行がない）、検査の途中のハブの再起動（`ended_at` が NULL のまま残る） | `checks_unfinished`（順13）で拒否し続ける。残る道は取消しだけ（10章） | ― |

製造は、作業ブランチの更新と検査の後の処理（`scheduleAdvanceWorkBranch` の `nextLaunch` の予約を含む）が、一時停止中・取消しの後に状態を進めたり起動を予約したりしないことを確かめる。予約は起動の前の確かめ（状態の照合）で止まる。遷移をしているなら、状態の照合を足す。B-17。

### 2.5 取消しの判子 `stamp_cancel`（No.24）

- 入力 `CancelStampInput`：`idempotency_key`、`work_no`、`shown_target: { state, last_transition_seq }`、`reason`（必須）、`shown_clones`。
- 拒否：一時停止と同じ順1〜3、5、7。順4 の凍結は**当てない**（2.7.2）。一時停止中は拒否しない（No.24 の遷移元は一時停止を含む）。処理の順は 2.2 の段A〜D。
- 成立：承認記録（種類 `cancel`。入力に段Bの `checked_clones`）、監督名義の `command` の投稿（要約「取消し：<理由>」。理由は通知と同じく200字までで切り、「…」を付ける）、No.24（`stamp_cancel@supervisor`、`cancelled`）、未失効の起動記録の失効（`killed`）、`wake_requests` の `superseded`（`ticket_not_workable`）、統括担当と監督への通知（要約は「作業番号 <作業番号>：」に続けて固定の句「監督の指令で取り消しました」を置き、理由（先頭から200字まで。超える分は切って末尾に「…」を付ける。全文は承認記録の入力に残る）、止める起動、各枠の追跡済みファイルの未コミット差分「あり／なし／不明」、「作業クローンと作業ブランチは残しています」を入れる。そのチケットに 2.7.3 の `boot_close_launch` の操作記録のある起動があれば、「ハブの再起動の前の起動 #… のプロセスは、ハブからは止められません。ハブ機で確かめてください」を足す）。段Dで 2.6 を呼ぶ。
- 作業クローンの破棄、本線の写しの参照の削除（BR-028）は作らない（質問3 A。10章）。`clones.discarded_at` は書かない。

### 2.6 チケットの起動を止める処理（A-14e を監督の経路で満たす）

`JobCoordinator` に `stopTicketLaunches(ticketId)` を足す。一時停止と取消しの判子が、2.2 の段Dで呼ぶ（`trackTask` で追う）。

「停止の処理中」の持ち方：`JobCoordinator` に、メモリの集合を2つ持つ。①`stoppingTickets`（チケット）：段Cの確定の直後に、`await` を挟まず同期で入れ、下の4の後（失敗・例外でも `finally` で）外す。②`stoppingLaunches`（起動記録の id）：下の3で監督の停止を求めた起動を入れ、その停止の結果が出たときに外す。結果が出たときとは、(a) その起動への `killLaunch` が `killProcessGroup` の応答を受けて処理を終えた（成功なら終了を記録した後、失敗なら `blockedSlots` に入れて通知した後。`finally` で外す）、(b) `pgid` が来ないまま起動が終わった（`runLaunchCli` の終わりで、`pendingKillReasons` にその起動が残っていれば、それを消して外す）、のどちらか。`pgid` が未設定で `pendingKillReasons` に控えただけの `killLaunch` は、結果が出ていないので外さない（`started` の合図で別のタスクとして走る停止の結果を待つ）。チケットが「停止の処理中」とは、①にある、又は②にそのチケットの起動がある、ことをいう。その間、再開の判子は 2.3.2 の順8 `stop_in_progress` で拒否する（段A・段Cの両方で見る）。これで、遅れて走る停止の結果より先に終了が記録された場合にも、順8〜10 を通り抜けない。ハブの再起動で集合は消えるが、そのときは 2.7.3 の条件で守る。

1. 待ち行列 `launchQueue` から、そのチケットの予約をすべて外す（`queuedKeys` も消す）。
2. チケットの鍵を取る（取れるまで待つ）。起動の準備中（鍵を持って、前提の確かめから `runLaunchCli` の登録まで）の予約があれば、その終わりを待つことになる。準備中の予約は、起動記録を作る前の確かめ（`checkLaunchPreconditions`）で状態が合わず止まるか、起動記録を作った後なら、次の3で止められる。
3. そのチケットの `ended_at IS NULL` の起動記録ごとに、id を `stoppingLaunches` に入れてから `killLaunch(id, 'killed')` を呼ぶ（`pgid` が未設定なら、今の `pendingKillReasons` の仕組みで、`started` の合図の到着時に止まる。`runLaunchCli` の `started` の処理）。
4. 鍵を放す。①の印を外す（②は結果が出たときに外れる）。

あわせて、起動の予約の処理（`processLaunchReservationBody`）を次のとおり直す。

5. チケットの鍵を取った**後**にも、`blockedSlots` にその枠があるかを見直し、あれば止める（今は鍵の前に1回見るだけで、鍵を待つ間に停止の処理が `blockedSlots` を足しても気づかない）。さらに、起動記録を INSERT するトランザクションの中でも `blockedSlots` を見て、あれば INSERT しない。
6. 起こす仕事の予約（`wakeRequestIds` がある）は、起動の前の確かめ（`checkLaunchPreconditions`）の**最初の方**（チケットを読んだ直後、状態の照合より前）で、対応する `wake_requests` の行がすべてまだ `reserved` であることを確かめる。そうでなければ `wake_superseded` で止める（監督への「起こせませんでした」の通知は出さない。行はすでに止めた側が閉じている）。状態の照合より前に置くのは、まだ `paused` の間に鍵を取った予約が `ticket_not_workable` で止まって「起こせませんでした」の通知を出さないようにするため。鍵待ちの間に一時停止 → 再開が入った場合も、行は一時停止で `superseded` になっているので、ここで止まる。遷移による予約は、今の `transition_changed`（遷移の通番の照合）で止まるので、直さない。

止める処理と、ほかの終わり方が重なったときの優先（Issue #16 の 2.6.2 の順と、その補足「記録済みの `end_reason` は後から書き換えない」のまま）：

- 同じ起動への停止の求めが重なったとき（監督の停止の応答待ちの間に期限切れのタイマーが走る、など）：`killLaunch` は、`requestedEndReasons` にその起動の理由が既にあれば上書きせず、**先に求めた理由を保つ**（今のコードは呼出しごとに上書きする。ここを直す）。監督の停止の後に期限切れが重なっても、`end_reason` は `killed` になる。

- 納品・判定で失効済み（`revoke_reason` が `delivered`・`verdict`）の起動：2.2 の4 で失効させない。`stopTicketLaunches` の `killLaunch` は今のコードどおり理由を `delivered`・`verdict` として呼ぶ（2.6.2 の順1 が先に当たる）。
- 期限切れ・起動の失敗・プロセスの終了がすでに記録されている起動：`ended_at` が埋まっているので `killLaunch` は何もしない。記録済みの `end_reason` を `killed` に書き換えない。期限切れ・終了コードが0でない場合は、今のとおり `pauseForFailure` が理由に `cli_failure` を足す（一時停止中）か、何もしない（取消し）。
- 止める処理の後に終了が記録される起動：`end_reason = 'killed'`（2.6.2 の順2）。

終了の記録とのつながり（Issue #16 の 2.6.2）：

- 止められた起動は `end_reason = 'killed'` で終わり、2.6.2 の2（判定なし、通知なし、`pending` を `superseded`）に当たる。止めた側の通知は 2.2・2.5 の6 で出している。
- 停止を求める**前**にプロセスが自分で終わった場合：終了コード0なら、チケットが一時停止・取消しなので「出すべき成果」がなく（2.6.1 の2）、待機（`waiting`）として記録される。終了コードが0でなければ 2.6.2 の4 に当たり、`pauseForFailure` は、一時停止中なら理由に `cli_failure` を足すだけ、取消し（終端）なら何もしない（今のコードのまま）。理由が `supervisor` と `cli_failure` の2つになっても、再開は通る（2.3.2 の順7）。停止を求めた**後**に終わった場合は、今のコードの `exit` の合図の処理（`requestedEndReasons` があれば終了コードにかかわらず `killed`。`timeout` なら `timeout`）のとおり、`end_reason = 'killed'` になり、2.6.2 の2 に当たる。
- 終了を確かめられない場合（起動係が残っていると返す、又は起動係の口の失敗）：今の `killLaunch` のとおり、枠を `blockedSlots` に入れ、統括・監督へ通知する。起動記録は `ended_at IS NULL` のまま残る。この間、再開は 2.3.2 の順9 で拒否される。後でプロセスが終わって終了が記録されても、枠が `blockedSlots` にある間は順10 で拒否される。終了の記録が、止めた結果（`blockedSlots` への追加）より先に届く順でも、`stoppingLaunches` に残っている間は順8 で拒否され、外れる時点では `blockedSlots` が決まっているので、順10 で拒否される。`started` の合図が遅れて、停止が別のタスクで走る場合も同じ（B-04）。`blockedSlots` を解く口（表D7-3 の「終了を確認した」のハブ機上のコマンド、DQ-15）は、この Issue では作らない（10章）。今のコードでは、同じ枠の後の `killLaunch` が成功したとき、又はハブの再起動で解ける。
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
- 2.3.2 の順11：そのチケットの起動記録のどれかに、次の (a) 又は (b) が当たれば、再開を拒否し続ける。(a) `operation = 'boot_close_launch'`・`target = 'launch:<id>'` の操作記録がある。(b) 起動記録そのものが `revoke_reason = 'hub_restart' AND end_reason = 'killed' AND ended_at = revoked_at` である（この Issue より前の版のハブが起動のときに閉じた行。前の版には操作記録がない）。時刻による絞り込み（版0.2 の「最新の No.22 より後に始まったもの」）はしない（No.22 と同じミリ秒に始まった起動を漏らすため）。操作記録と起動記録は消えないので、再々起動をまたいでも拒否は続く。そのチケットに残る道は取消しだけである（「終了を確認した」のコマンド DQ-15 は先送り。10章）。失効の有無は問わない。
- 実際には、一時停止中のチケットに起動中の記録が残るのは、監督の一時停止で終了を確かめられないまま、ハブを止めた場合だけである（`shutdown` の停止の試みの結果は記録されない）。作業中のチケットにも同じ行は残るが、凍結中の作業中のチケットは再開も一時停止もできない（2.7.2）ので、条件に当たっても動きは変わらない。
- 絞り込みを外して困る筋書きがないかの確かめ：(a)(b) の行を持つチケットは、ハブの起動のときに未終了の起動があったチケットである。それが一時停止中なら、守りたい場合そのものである。作業中なら凍結され、凍結中の作業中のチケットは一時停止も再開もできない（2.7.2）ので、一時停止中に戻ることはない。凍結から外れるのは再開の判子だけで、再開は (a)(b) で拒否される。よって、(a)(b) に当たるのに再開してよいチケットが生じる筋書きはない。
- (b) の確かめ（実物）：起動の処理の UPDATE は、最初の版（`5470cdd`）から今まで同じ COALESCE の形である（`git log -L` で確かめた）。前の版には判子がなく、`revoke_reason` が先に埋まるのは納品・判定（`delivered`・`verdict`）と終了（`exited`）だけである。未失効・未終了だった行は (b) に当たる。納品・判定で失効済みのまま未終了だった行は、`revoked_at` が納品の時刻のままなので (b) に当たらない。この行を持つチケットが、前の版のうちに別の起動の障害で一時停止になっていた場合は、再開が通ってしまう。起こりにくく、害は残ったプロセス（識別子は失効済み）なので、残る穴として10章に書く。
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
| 一時停止の判子 | 1件。「作業番号 <作業番号>：」に続けて「監督の指令で一時停止しました」 |
| 再開の判子 | 1件。「作業番号 <作業番号>：」に続けて「監督の指令で再開しました」 |
| 取消しの判子 | 1件。「作業番号 <作業番号>：」に続けて「監督の指令で取り消しました」 |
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
| `test/hub/pause-resume.test.ts`（新規） | B-01〜B-21（B-02b、B-03 の③、B-05b、B-06b、B-15b、B-17b を含む）。実装の独立レビューの反映で足した B-02c・B-04b・B-04c・B-06c・B-09b・B-15c（末尾の補足） |
| `test/hub/fakes.ts` | 起動係の代役に、`cloneStatus` の結果と `createClone` の失敗と `killProcessGroup` の残りを差し替える口（既にあれば使う） |
| `test/hub/ledger.test.ts` | A-04 の `inFirstScope` の一覧に 22・24 を足す（期待値の更新。名前の「13行」も直す） |
| `test/ui/http.test.ts`、`test/ui/fake-stamp-service.ts` | B-22 |
| `test/hubgit/verify-m28.test.ts`（新規。置き場所は既存の m12 の試験に合わせる） | B-23 |

### 3.4 実機の確認スクリプト（`src/hubgit/verify/`）

製造の前提：第2段（確認スクリプト）の製造は、Issue #30 の PR #31（枝 `fix/issue-30-m12-verify`、`2618212`）が `main` に入り、`origin/main` をこの枝へ取り込んだ後に始める（3.4.2 の部品がそれまで無いため）。

| 本 | ファイル | 段 |
|---|---|---|
| 共通 | `m28-common.ts`（新規） | m28 が独自に持つものだけを置く（3.4.2）。ほかは Issue #30 が作る共通の部品を使う（3.4.2） |
| 1 | `m28-1-prepare.ts` | 段1-1 前提の点検／段1-2 sudo の行の表示（空行区切り）と監督の実行の確かめ（ハブの領域 0700、設定の控えと sha256）／段1-3 試験用のリポジトリ・写し・ハブの領域と設定の作成、試験用の合言葉の書込み／段1-4 `npm run check` の終了コードの記録／段1-5 共有の領域の残りの点検（3.4.1） |
| 2 | `m28-2-run.ts` | 段2-1 共有の領域の残りの点検（ハブを起動する直前。3.4.1）とハブの起動、判子の画面の場所と試験用の合言葉の表示／段2-2 統括の起動の1行と指示文を示して止まる／段2-3 チケットAの起票の検知／段2-4 設計の納品／段2-5 設計承認の判子を求めて止まる／段2-6 製造の起動（未終了の起動記録と `pgid`）の検知 → 「監督の操作：一時停止の判子」／段2-7 一時停止と、プロセスが消えたことの確かめ（60秒以内）／段2-8 「監督の操作：再開の判子（画面の未コミット差分を確かめる）」→ 新しい起動の検知／段2-9 検収・マージを求めて止まる・完了の検知／段2-10 チケットBの起票と、担当の起動中の検知 → 「監督の操作：取消しの判子」／段2-11 取消しとプロセスの消滅の確かめ、ハブの停止 |
| 3 | `m28-3-check.ts` | 段3-1 J-01〜J-09 の判定／段3-2 集計と結果ファイルへの記録／段3-3 片付け（残りを表示してから、全部を消す行を示す。sudo の行は表示だけ。3.4.1） |

定数（#16 の確認と重ならないもの）：

| 項目 | 値 |
|---|---|
| ハブの領域 | `/opt/noraneko-hub-m28` |
| 試験用のリポジトリ | `/opt/noraneko-test-repo-m28` |
| 本線の写し | `/opt/noraneko-work/mirrors/noraneko-test-repo-m28.git`（起動係が許す場所の決まりは m12 と同じ。1本目で点検する） |
| MCP のポート | 47110 |
| 判子の画面のポート | 47111 |
| 結果ファイル | `/opt/noraneko-hub-m28/verify-m28-state.json`（作業番号A・B、各段の状態と時刻、段2-7・2-11 のプロセスの観測、項目ごとの結果） |

#### 3.4.1 sudo の行、合言葉、共有の領域の点検と片付け（Issue #30 と揃える。軽い形）

#16 の `m12-*` の実機の通しで起きた不具合（ハブの領域が 700 でない、設定の控えの上書き、共有の領域の番号の重なり）と、監督の要望（0.2、2026-12-11 の言葉1〜3）を、Issue #30 が `m12-*` で承認を受けた形に揃えて扱う。`m12-*` と #30 の枝のファイルは変えない。

番号の決まり方（実物で確かめた。重なりの理由）：作業番号は台帳の `MAX(work_seq)+1`（`src/hub/operations.ts` 644〜648行付近、`formatWorkNo` は `src/hub/ledger.ts` 29行）、起動の番号と検査の番号は台帳の通番で、新しい台帳ではいつも同じ番号（最初の作業番号は `NRK-0000013`、起動・検査は1）から始まる。共有の作業の根の下の名前は `clones/<作業番号>/<枠>`、`launches/<起動の番号>`、`checks/<検査の番号>`（`src/hub/jobs.ts` 1149行、`src/launcher/config.ts` 287〜288行、`src/launcher/operations.ts` 296〜297行・1161〜1162行）。起動係は既にある先を `precondition` で断る（`src/launcher/paths.ts` 171・323行）。m28 は m12 の後に流すので、m12 の残りがあれば必ず重なる。台帳の番号の始まりをずらす手は既存のコードにないので、製品のコードは変えず、点検と片付けで扱う。

| 点 | m28 での形 |
|---|---|
| ハブの領域の権限 | sudo の行に `sudo chmod 0700 /opt/noraneko-hub-m28` を、持ち主を変える行の後に入れる。段1-2 の点検で 0700 を確かめ、違えば止まってその行を示す（`src/hub/main.ts` の `ensureSecureDir` が、700 でない既存の領域で止まるため） |
| 設定の控え | 控えの名前は `/opt/noraneko-launcher/launcher-config.json.bak-verify`（#16 と #28 で1つ。Issue #30 で確定）。古い控え `launcher-config.json.bak-m12` があれば、1本目は止まり、それを設定へ戻す1行だけを示す（#30 の守り。共通の部品を使って同じ動きにする）。控えを取る行は、sudo を1回だけ使い、控えがあれば上書きしない1行：`sudo /bin/sh -c 'test -e "$2" \|\| cp -p "$1" "$2"' sh /opt/noraneko-launcher/launcher-config.json /opt/noraneko-launcher/launcher-config.json.bak-verify`。書換えの前と後の設定の sha256 を、m28 の結果ファイルに記録し、控えの sha256 が書換えの前の値と、いまの設定が書換えの後の値と合わなければ止まり、控えを取る行も書き換える行も戻す行も出さない（#30 の 2.3 と同じ表の確かめ）。版0.3 の `.bak-m28` の行はやめる |
| sudo の行の表示 | 1行ずつ、間に空行を1行はさんで出す。行頭に空白を付けない。1行に sudo は1回だけ（#30 の 2.4。監督の言葉2「sudoするコマンドは、一行ずつ空けてもらえるとコピペしやすいです。」） |
| 合言葉 | 試験用に固定する（監督の言葉3）。段1-3 で `/opt/noraneko-hub-m28/passphrase`（0600）に `noraneko`＋1本目を流した日の月日4桁（例 `noraneko1211`）を書く。ハブは既にある `passphrase` を読む（`src/hub/main.ts` の `loadOrCreateSecretLine`）ので、ハブの本体は変えない。2本目の段2-1 で、判子の画面の場所と並べて1回表示する。値は、結果ファイル・試行の記録・ハブの設定・指示文・試験の出力に書かない（#30 の 2.5 と B-14 と同じ範囲）。2本目が途中で止まりハブを止められなかったときは「試験用のハブが残っています。ポート 47111 の判子の画面は試験用の合言葉で開けます。2本目の端末を Ctrl-C で止めてください」と出す |
| 通しの前の点検（段1-5、段2-1 のハブの起動の直前） | 共有の `clones`・`launches`・`checks` の直下（`clones` は深さ2まで）の名前の一覧を、監督が流す1行で取る：`sudo find /opt/noraneko-work/clones /opt/noraneko-work/launches /opt/noraneko-work/checks -mindepth 1 -maxdepth 2 -print > /opt/noraneko-hub-m28/work-listing.txt`。Enter の後に読み、ファイルが無い・Enter を待ち始めた時より古い・読めないときは止まって同じ1行を示す。**残りが1つでもあれば**止まり、残りの名前（作業の根からの相対）を表示し、中身を見る行と**全部を消す行**を、共通の部品 `workAreaViewLine`・`workAreaEraseLine`（3.4.2）で示す。実物の行は、見る行が `sudo find /opt/noraneko-work/clones /opt/noraneko-work/launches /opt/noraneko-work/checks -mindepth 1 -maxdepth 1 -print`、消す行が `sudo find /opt/noraneko-work/clones /opt/noraneko-work/launches /opt/noraneko-work/checks -mindepth 1 -maxdepth 1 -exec rm -rf {} +`（`src/hubgit/verify/m12-common.ts` 472〜478行）。監督が見て、消して、流し直す。版0.3 の「見込みの番号の範囲との重なりの判定」と `findSharedOverlaps` はやめる |
| 通しの後の片付け（段3-3） | 一覧を取る1行を示して読み、残りの名前を表示してから、「普段のハブで動かしているチケットがあれば、消さないでください」と1行出し、全部を消す行（上と同じ）を示す。続けて、起動係の設定を戻す行（sha256 が合うときだけ。`sudo mv -f <控え> <設定>`）、試験用の写し・試験用のリポジトリ・ハブの領域を消す行を示す。番号や時刻で「今回作った物」を見分ける仕組みは作らない（監督の言葉1「今のところ実運用では使っていないので、特に問題にはならないと思います。確認の上消してしまうのはどうでしょうか？」）。sudo の行は表示だけ |
| `--reset` の前 | 試験用のハブが止まっていることを確かめる：ポート 47110・47111 の両方で `127.0.0.1` への接続が「拒否された」で終わり、台帳の `ledger.db-wal` が無いか、5秒の間に大きさも時刻も変わらない。確かめられなければ何も消さず、終了コード1で「試験用のハブが動いているかもしれません。2本目の端末を Ctrl-C で止めてから、流し直す」と示す（#30 の 2.1.6 と同じ。プロセスを探して止めることはしない） |
| 順と、続けて流すとき | m12（#16）の片付けが終わってから m28 を流す（両方とも同じ番号から始まるので、片付けの前に流すと m28 の点検で止まる。#30 の6章の11）。控えの名前 `.bak-verify` は #16 と #28 で共通なので、**先の試行の片付けで控えを設定へ戻して（`backupRestoreLine` の行を流して）から**次を流す。戻さずに m28 の1本目を流すと、共通の部品 `planConfigBackup` が、控えはあるが m28 の結果ファイルに `config_before_sha256` が無いので `{ action: 'stop', reason: '控えがありますが、結果ファイルに設定の照合の値（書換え前）がありません' }` を返し、段1-2 で止まる（控えを取る行も、設定を書き換える行も出さない。写しの `m12-common.ts` 560〜578行）。古い控え `.bak-m12` があれば、`old-backup` を返し、それを戻す1行（`oldBackupRestoreLine`）だけを示して止まる |

#### 3.4.2 Issue #30 の共通の部品と、m28 が独自に持つもの

`m28-*` は、Issue #30（PR #31、`2618212`）が作った共通の部品を使う。名前・引数・戻りの型は、`2618212` の写しで確かめた（行番号は写しの `src/hubgit/verify/m12-common.ts` のもの。ほかのファイルは名前を付けた）。`m12-common.ts`・`m12-*.ts` は変えない（変えなくて済むことを確かめた）。

**配置の包み（m28 の要）**：部品の多くは `M12Layout`（`m12Layout` の戻りの型。`{ M12, FILES, resetFiles }`。27〜77行）を引数に取り、その `M12.hubHome`・`M12.testRepo`・`M12.testMirror`・`M12.mcpPort`・`M12.uiPort`・`FILES.*` だけを読む。`m12Layout(root, ports)` はポートだけを変えられ、ハブの領域・試験用のリポジトリ・本線の写し・結果ファイルの名前は `m12` で固定である。そこで `m28-common.ts` に `m28Layout(root = '', ports = { mcpPort: 47110, uiPort: 47111 }): M12Layout` を置き、`m12Layout(root, ports)` の戻りを基に、次の項目だけを m28 の値で上書きした同じ形の値を返す（型は `M12Layout` のまま通る。各項目が `string`・`number` で、`as const` で縛られていないことを写しで確かめた）：`M12.testRepo`（`<root>/opt/noraneko-test-repo-m28`）、`M12.testMirror`（`<root>/opt/noraneko-work/mirrors/noraneko-test-repo-m28.git`）、`M12.hubHome`（`<root>/opt/noraneko-hub-m28`）、`M12.projectName`（`m28-demo`）、`FILES` の全項目（m28 のハブの領域の下。結果ファイルは `verify-m28-state.json`）、`resetFiles`（同じ並びを m28 の `FILES` で作り直す）。控えの名前（`launcherBackup`・`launcherOldBackup`）、起動係の場所、作業の根、検収のモデル（`copilotModel` は写しで既に `GeminiAPI/gemini-4-neon`。18行）は基のまま使う。`M28.copilotModel` は、この `M12.copilotModel` を指す別名とし、値を二重に書かない（版0.4 の「定数1か所」は、#30 の定数1か所に寄せる形に読み替える）。

**状態の型の包み**：控えの部品（`planConfigBackup`・`confirmBackupAfterSudo`・`backupRestorable`）は `M12State`（117〜131行）を取る。m28 の結果ファイルの型を `M28State = M12State & { workNoB: string \| null; processObservations: …; }` とし、`M12State.workNo` をチケットA の作業番号に使う。`newState`・`readState`・`writeState`・`decideStart`・`recordStage`・`describeProgress` は、段の一覧 `STAGE_ORDER`・`STAGE_NAMES`（170〜210行）が m12 の段なので、m28 の段で同じ形のものを `m28-common.ts` に作る（`config_before_sha256`・`config_after_sha256` を `--reset` でも引き継ぐ点は写しと同じにする）。

| 部品（場所） | 引数・戻り（写しで確かめた） | m28 での扱い |
|---|---|---|
| `m12Layout(root, ports)`（27行）、型 `M12Layout`（77行） | `{ M12, FILES, resetFiles }` | 包みが要る。上の `m28Layout` |
| `showSudoBlock(io, items)`（457行） | `io: M12Io`、`items: string[]`。`sudo ` で始まる行の後に空行を1行出す | そのまま使う |
| `WORK_AREA_NOTE`（465行）、`workAreaViewLine(layout)`（472行）、`workAreaEraseLine(layout)`（476行） | 作業の根の `clones`・`launches`・`checks` を `find -mindepth 1 -maxdepth 1` で見る・消す行 | そのまま使う（`m28Layout` を渡す。作業の根は共通） |
| `cleanupItems(layout, restorable)`（`m12-3-check.ts` 190行） | 見る行、注意の1行、消す行、戻す行（`restorable` のときだけ）、本線の写しを消す行、試験用のリポジトリとハブの領域を消す行 | そのまま使う（`m28Layout` を渡すと m28 の場所になる）。`m12-3-check.ts` の入口は `isEntrypoint` で守られているので、import しても走らない |
| `probePort(port)`（483行）、`checkHubStopped(layout, options)`（506行）、`HUB_RUNNING_NOTE`・`HUB_RUNNING_NEXT` | ポートは `layout.M12.mcpPort`・`uiPort`、台帳は `layout.FILES.ledger` | そのまま使う（`m28Layout` で 47110・47111 と m28 の台帳になる） |
| `sha256OfFile`（529行）、`backupTakeLine`・`oldBackupRestoreLine`・`backupRestoreLine`（538〜551行）、`planConfigBackup(layout, state)`（560行。戻りは `old-backup`／`take`／`keep`／`stop`）、`confirmBackupAfterSudo(layout, state)`（581行）、`backupRestorable(layout, state)`（596行） | 控えの名前は `.bak-verify`（14行）、古い控えは `.bak-m12`（16行） | そのまま使う。`state` には `M28State`（`M12State` を含む）を渡す |
| `testPassphrase(now)`（610行）、`writeTestPassphrase(layout, now)`（616行）、`readTestPassphrase(layout)`（622行） | `layout.FILES.passphrase` に 0600 で書く・読む | そのまま使う |
| `hubHomeChmodLine(layout)`（`m12-1-prepare.ts` 43行） | `sudo chmod 0700 <hubHome>` | そのまま使う |
| `sudoLines(layout, withBackup)`（`m12-1-prepare.ts` 49行） | 領域の作成・持ち主・0700・控え・設定の書換え（`copilotModel`・`testMirror`・`testRepo` を layout から取る）・受注者のホームの控え | そのまま使う（`m28Layout` を渡すと、m28 の領域・本線の写しで、足すモデルは `GeminiAPI/gemini-4-neon` になる）。入口は `isEntrypoint` で守られている |
| `m12ModelTable()`（85行） | 引数なし。`{codex, default, openai}`・`{copilot, COPILOT_MODEL, google}` | そのまま使う（m28 の編成と同じ2行） |
| 汎用（`M12Io`・`consoleIo`・`emit`・`emitErr`・`formatOutput`・`StopError`・`reportStop(err, io)`・`askEnter`・`askYesNo`・`sleep`・`waitUntil`・`runCommand`・`queryAll`・`queryOne`・`tally`・`tallyLine`・`parseM12Args`） | m12 の定数・型に縛られない | そのまま使う |
| `openLedgerReadOnly(dbPath)`（415行） | 既定が m12 の台帳 | 引数に `m28Layout().FILES.ledger` を渡して使う |
| `buildOrchestratorInstructions(M12)`（428行）、`orchestratorLaunchLine(layout)`（448行） | m12 の題材と指示文 | 使えない（題材と試験の文が違う）。m28 の版を `m28-common.ts` に作る。統括を起動する1行は `orchestratorLaunchLine(m28Layout())` で m28 の場所になるので、そのまま使ってよい |
| `newState`・`readState`・`writeState`・`decideStart`・`recordStage`・`describeProgress`・`STAGE_ORDER`・`STAGE_NAMES`・`STAGE_LIMIT_MIN` | m12 の段の一覧と `M12State` に縛られる | 使えない。m28 の版を作る（上の「状態の型の包み」） |

m28 が独自に持つもの（`m28-common.ts` と各本）：`m28Layout`、`M28State` と状態の読み書き・段の一覧・段の上限、題材と指示文（3.4 の題材の節）、J-01〜J-09 の判定、m28 だけの段（段2-6〜2-8 の一時停止・プロセスの消滅の確かめ・再開、段2-10〜2-11 の取消し）。

#30 の部品でまかなえず m28 で足すもの：プロセスが消えたことの確かめ（`ps -A -o pgid=` を読む。下）と、判子を押す時間を稼ぐための2秒ごとの起動記録の見張り（3.4 の題材の節）。


- プロセスが消えたことの確かめ：スクリプトが `ps -A -o pgid=`（sudo なし）を読み、起動記録の `pgid` のプロセスが残っていないことを、判子の後60秒の間に2秒ごとに見る。観測の結果と時刻を結果ファイルに残す。
- 流し方・表示・流し直し・sudo・認証情報の扱いは、Issue #16 の設計書 3.5.1〜3.5.3 に、3.4.1・3.4.2 の直しを加えたもの（2本目は途中からの再開をしない。`--reset` はハブの停止を確かめてから、試験用の領域の物を消す。共有の領域（`/opt/noraneko-work` の下）の物は、3.4.1 の点検と片付けの形で扱い、sudo の行の表示だけにする）。
- 2本目が統括に渡す指示文（`buildOrchestratorInstructions` の m28 版）には、下の「題材」と「編成」をそのまま書き、試験のための次の2文を入れる。「チケットAの製造の途中で、監督が一時停止と再開をします。一時停止の通知を受けたら、再開の通知を wait_for_event で待ち、それまで何もしないでください。」「チケットAが完了したら、2件目のチケットBを起票し、編成を出してください。Bは設計の途中で監督が取り消します。取消しの通知を受けたら、作業を終えてください。」

題材（設計で決める。製造担当・統括が推測で変えない。どちらも1本目が作る試験用のリポジトリの中で完結し、外部への通信・秘密・依存パッケージの導入を要しない）：

| チケット | 題材と受け入れ条件（指示文に書く文） | 判子を押す起動 |
|---|---|---|
| A | 試験用本線に、テキストの集計の小さな部品を作る。`src/textstats/words.js`（関数 `countWords(text)`：空白で区切った語の数を返す。空文字と空白だけなら0）、`src/textstats/chars.js`（関数 `charFrequency(text)`：空白を除く文字ごとの出現数を、文字の昇順に並べた `[文字, 数]` の配列で返す）、`src/textstats/index.js`（関数 `summarize(text)`：`{ words, topChar }` を返す。`topChar` は最も多い文字、同数なら昇順で先、文字がなければ null）を、ES モジュールの名前つきエクスポートで作る。`test/textstats.test.js` に `node:test` と `node:assert` だけを使ったテストを、関数ごとに3件以上（空文字、日本語を含む文、同数の場合）書く。製造担当は、納品の前に `node --test test/` を流し、すべて通ってから納品する。受け入れ条件：(1) 3ファイルと試験のファイルがある、(2) `node --test test/` がすべて通る、(3) ほかのファイルを変えない | 製造の起動中（段2-6） |
| B | README.md の末尾に「m28 の取消しの試験用」の1行を足す。受け入れ条件：README.md の末尾の1行だけが増える | 設計の起動中（段2-10。編成の受理で設計の起動が予約された直後） |

Aは、ファイルが4つで、テストを書いて流してから納品するので、製造の起動は数分かかる見込み（実物で測っていない）。Bは小さいが、設計の起動は CLI の立上りと設計書の作成を含むので、1分前後はかかる見込み。

判子を押す時間を稼ぐ工夫（担当のプロセスを外から止めたり遅らせたりする細工はしない）：

- 段2-2 で、判子の画面の URL を示し、監督にログインして開いたままにしておいてもらう（「監督の操作：判子の画面を開き、合言葉でログインしておく」）。
- 段2-5（設計承認の判子）の後、段2-6 は製造の起動記録を2秒ごとに見る（ほかの段の30秒ごとの表示とは別）。未終了の製造の起動記録を見つけたら、すぐに作業番号Aと「一時停止」ボタンの場所を示して「監督の操作：一時停止の判子（理由：m28 の試験）」と出す。Bも同じく、編成の受理の後は設計の起動記録を2秒ごとに見る。
- それでも判子の時点で未終了の起動がなかった場合は、今のとおり段2-7（Bは段2-11）を不合格として止まる。`--reset` でやり直す。

編成（統括が `propose_roster` に入れる値。A・B共通。AGY は使わない（使用枠の温存。監督の指示））：

| 段 | cli | model | ハブのモデル表の提供元 |
|---|---|---|---|
| 設計 | `codex` | `default` | `openai` |
| 製造 | `codex` | `default` | `openai` |
| 検収 | `copilot` | `GeminiAPI/gemini-4-neon`（`m28-common.ts` の定数 `M28.copilotModel`。値は `m12-common.ts` の `M12.copilotModel`（Issue #30 で `GeminiAPI/gemini-4-neon`）を指す別名とし、値を二重に書かない。3.4.2） | `google` |

- 独立性の判定に通る根拠：判定に使う提供元は、ハブの設定のモデル表の `model_vendor` である。`propose_roster`（`src/hub/operations.ts` 814〜832行付近）は、枠ごとに `findModelEntry(model_table, cli, model)`（`src/hub/roster.ts` 6行）でモデル表の行を引き、`vendorByPhase[phase] = entry.model_vendor` として `evaluateIndependence` に渡す。CLI の提供元（`vendorByCli`。`src/contracts/domain.ts` 181行。copilot は `github`）は、枠の `vendor` として記録されるだけで、判定には使われない。`evaluateIndependence`（`src/hub/roster.ts` 60〜116行付近）が見るのは、検収の枠の提供元が、設計の枠・製造の枠の提供元、及び同じチケットの過去の設計・製造の提供元と同じでないことだけである（設計と製造が同じ提供元であることは見ない）。上の編成は、検収が `google`、設計・製造が `openai` なので通る。
- ハブの設定のモデル表（1本目が書く）：`{ cli: 'codex', model: 'default', model_vendor: 'openai' }` と `{ cli: 'copilot', model: M28.copilotModel, model_vendor: 'google' }` の2行。
- 起動係の設定（`/opt/noraneko-launcher/launcher-config.json`。1本目が sudo の行として表示し、監督が流す）に要る項目は、m12 の1本目と同じ形で、`write_file.launch_dir` に `brief.json`、`clis.copilot.models` に `M28.copilotModel` の値（`GeminiAPI/gemini-4-neon`。今の設定には `NRKAZClaudeWorkers/claude-opus-5-5` の1件だけがある、と首席統括担当が確かめた。足し済みなら足さない形の sudo の行にする）、`check_executables` に node、`mirrors` に m28 の本線の写しと試験用のリポジトリの組（`/opt/noraneko-work/mirrors/noraneko-test-repo-m28.git` と `/opt/noraneko-test-repo-m28`）を足す。m12 で足し済みの項目は、足し済みなら変えない（m12 の1行と同じく、重ねて足さない書き方）。1本目の点検は、`clis.codex.executable` と `clis.copilot.executable` があること（`agy` は見ない）と、`clis.copilot.models` に `M28.copilotModel` の値があること。
- Copilot の構成ファイル・認証情報は、設計でも製造でも読まない。構成名は、監督が貼った登録の抜粋と監督の決定（0.2、「検収はNeon」）による。
- 確かめていないこと：構成名 `GeminiAPI/gemini-4-neon` で Copilot が実際に起動できるかは、誰も確かめていない（1回目の実機の通しで分かる。違えば `M28.copilotModel` の1か所を替える）。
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
| B-02b | 2.6 の優先 | 一時停止の判子の時点で、①納品で失効済み・未終了の起動は `revoke_reason` が `delivered` のまま、`end_reason` が今のとおり、②期限切れで終了を記録済みの起動は `end_reason = 'timeout'` のまま（`killed` に書き換わらない）。③代役の `killProcessGroup` の応答を止めたまま（監督の停止の応答待ち）、時計を進めて期限切れのタイマーを走らせ、その後に応答（成功）を返す：起動の `end_reason = 'killed'`（`timeout` にならない）、理由に `cli_failure` が足されない |
| B-03 | 2.6 | ①遷移による予約が待ち行列にある（未処理）間、②同じチケットの枠に `wake_requests` の `pending`・`reserved` がある間、に一時停止の判子：`drainJobs` の後、そのチケットの起動記録の数が判子の前と同じ。`wake_requests` の行はすべて `superseded`（`close_reason = 'ticket_not_workable'`）。③試験がチケットの鍵を `tryAcquireTicketLock` で取った状態で、起こす仕事の予約を積み（鍵を待つ）、一時停止の判子を確定させる（`stopTicketLaunches` も同じ鍵を待つ）。試験が鍵を放し、`drainJobs` の後に再開の判子を確定させ、もう一度 `drainJobs`：鍵をどちらが先に取ったかにかかわらず、起こす仕事の予約からは起動記録ができず、「起こせませんでした」の監督への通知が0件、再開による `work` の起動記録が1件 |
| B-04 | 2.6 | 代役の `killProcessGroup` が `remaining > 0` を返す：起動の `ended_at` が NULL のまま、終了確認の失敗の通知（印「プロセス終了確認に失敗」）が1件、再開の判子が `launch_still_running` で拒否。その後、代役でプロセスの終了（終了コード0）を記録させると、再開の判子が `slot_end_unconfirmed` で拒否。別の筋書きで、代役の `killProcessGroup` の応答を止めておき、その間にプロセスの終了の記録を先に届ける：応答を返すまでの間の再開の判子は `stop_in_progress` で拒否、応答（`remaining > 0`）の後の再開の判子は `slot_end_unconfirmed` で拒否。さらに、代役の `startedGate` で `started` の合図を遅らせた起動に一時停止の判子を押す（`pgid` が未設定なので停止は控えられる）：`started` を通すまでの間の再開の判子は `stop_in_progress`。`started` を通し、遅れて走る `killProcessGroup` が `remaining > 0` を返す前にプロセスの終了を記録させても、その応答までの再開の判子は `stop_in_progress`、応答の後は `slot_end_unconfirmed` |
| B-05 | 2.2 | 一時停止の判子の拒否：一時停止中 → `already_paused`、`done` → `ticket_terminal`、理由が空 → `invalid_pause_input`、`shown_target` の `last_transition_seq` が古い → `shown_target_stale`。いずれも遷移の記録と承認記録の数が変わらず、操作記録に拒否が1行 |
| B-05b | 2.2、2.5（C-3b） | 4000字の理由で一時停止の判子と取消しの判子を押す：監督名義の `command` の投稿と、取消しの通知の要約の理由の部分が、先頭の200字＋「…」で、承認記録の入力の理由は4000字のまま |
| B-06 | 2.3.3 | 3つの判子それぞれ：同じ冪等キー・同じ入力で2回呼ぶと、2回目の応答が1回目と同じで、遷移の記録・承認記録・起動記録の数は1回分。同じキーで入力を変えると今の衝突の拒否。さらに、一時停止（キーP）→ 再開 → 新しい製造の起動が未終了、の後にキーPの一時停止を同じ入力で送り直す：控えの応答が返り、`killProcessGroup` は新しい起動に対して呼ばれず、新しい起動の `ended_at` は NULL のまま |
| B-06b | 2.2 の段C | 再開の判子の段B（`clone-status` の問合せ）の間に、代役の中で同じチケットへ取消しを確定させる：再開は `state_not_paused` で拒否され、No.22 の記録はなく、起動記録は増えない |
| B-07 | 2.3、2.4 | 製造中に `cli_failure` で一時停止したチケット（停止の前に製造の納品なし。製造担当に回答のない質問が1件ある）に再開の判子：応答 `accepted`、`launch_scheduled: true`、状態 `building`、遷移の記録に No.22・操作 `stamp_resume` が1件、承認記録 `resume_command` の入力に `shown_clones` と `checked_clones` がある。`drainJobs` の後、製造の枠に起動記録が1件増え、その `purpose = 'work'`、世代が前の最大＋1、識別子のハッシュが前の起動と違う。通知「監督の指令で再開しました」が1件で、要約に「追跡済みファイルの未コミット差分：」と「引き継がれません」を含む |
| B-08 | 2.4 | 設計承認待ちで一時停止の判子 → 再開：状態 `awaiting_design_approval`、`launch_scheduled: false`、`drainJobs` の後に起動記録が増えない |
| B-09 | 2.4 | 既存の不合格の経路（`test/hub/flows.test.ts` の「検収1回目 -> 不合格」と同じく、差し戻しの上限未満で、判定を記録して状態が `accepting` のまま残る）で、判定の受理の後、`decide_return` の前に一時停止 → 再開：応答 `launch_scheduled: false`、`drainJobs` の後に検収の枠の起動記録が増えない。`slotDeliveredInCurrentTurn` は、判定の時刻が `accepting` へ入った遷移と同じ時刻でも真を返す |
| B-10 | 2.3.2 | 再開の拒否の条件名：一時停止でない → `state_not_paused`、遷移の通番が古い → `shown_target_stale`、理由が `["cli_failure","quota"]` → `pause_reason_unresolved` で拒否され、その拒否の操作記録の `detail.reasons` が `["cli_failure","quota"]`、応答の `rejection.message` に `quota` を含む、未終了の起動がある → `launch_still_running`。複数に当たる入力（一時停止でなく通番も古い）では、表の順の先のもの（`state_not_paused`）になる |
| B-11 | 2.3.3 | 再開の成立の後、別の冪等キーで再開の判子 → `state_not_paused`。No.22 の記録は1件、起動の増分は1件 |
| B-12 | 2.3.1、2.5 | 代役の `cloneStatus` が `dirty_tracked: true` を返すとき、`stamp-check` の `clones` のその枠が `dirty: true`、再開の判子は `accepted`、通知の要約に「追跡済みファイルの未コミット差分：」があり、その後に、その枠について「<枠の名前>の枠：あり」がある（例：「追跡済みファイルの未コミット差分：設計の枠：なし、製造の枠：あり、検収の枠：不明」）。承認記録の `checked_clones` のその枠が `true`。`false` のとき「<枠の名前>の枠：なし」と `false`。`cloneStatus` が失敗を返すとき `dirty: null`、判子は `accepted`、要約に「<枠の名前>の枠：不明」。クローンの行がない枠は `dirty: null` |
| B-13 | 2.5 | 製造中で起動中のチケットに取消しの判子：状態 `cancelled`、No.24・操作 `stamp_cancel` が1件、承認記録 `cancel` が1件、起動が `killed` で終わり、`clones.discarded_at` が NULL のまま、通知「監督の指令で取り消しました」が1件で要約に「追跡済みファイルの未コミット差分：」を含む。`drainJobs` の後に起動記録が増えない。一時停止中のチケットにも取消しの判子が成立する |
| B-14 | 2.5 | 取消しの拒否：`cancelled` → `ticket_terminal`、理由が空 → `invalid_cancel_input`、通番が古い → `shown_target_stale` |
| B-15 | 2.8 | 起動係の代役を、作成したクローンの場所を覚え、既にある場所への作成を拒否するものにする。①前の試みのクローンの場所を代役に占有させた状態で、製造の遷移による予約：起動記録が作られず、状態 `paused`、`paused_from_state = 'building'`、理由 `["cli_failure"]`、No.20・`hub_pause` が1件、通知「チケットを一時停止しました（理由：cli_failure」が1件。②占有を残したまま再開：もう一度同じ場所が選ばれて作成が拒否され、状態が `paused` に戻り、起動記録は0件のまま。③代役の占有を外して（監督の片付けに当たる）再開：製造の起動記録が1件できる。同じ①〜③を設計の枠の予約（状態 `opened`）でも確かめる |
| B-15b | 2.8 | 起こす仕事の予約（回答の起動）でクローンの作成が拒否されたとき：チケットの状態は変わらず、No.20 の記録はなく、今の通知（「作業クローンの作成に失敗したため」）が1件 |
| B-16 | 2.8 | 代役の `createClone` が違う先頭を返す（`clone_head_mismatch`）とき、B-15 の①と同じ結果 |
| B-17 | 2.4.1 | 製造の納品を受理させ（状態 `accepting`）、代役で作業ブランチの更新の完了を止めている間に一時停止の判子：再開の判子は `stop_in_progress`。更新と検査（合格）を完了させても、一時停止中は状態が `paused` のまま、遷移の記録と起動記録は増えない。後処理と停止の処理が終わった後の再開の判子は `accepted` で、状態 `accepting`、検収の枠の起動記録が1件できる |
| B-17b | 2.3.2 の順12・13 | 停止の処理中の印のない状態で、条件名を個別に確かめる：①`failedBranchUpdates` にチケットがある一時停止中（`paused_from_state = 'accepting'`）→ `branch_update_unfinished`。②`ended_at` が NULL の `check_runs` が残った台帳でハブを起動し直した一時停止中のチケット → `checks_unfinished`。③最新の製造の納品の版の `check_runs` が `ended_at` あり・`all_required_ok` NULL（検査の基盤の失敗）→ `checks_unfinished`。④その版の `check_runs` がない → `checks_unfinished`。⑤その版の検査が不合格（`all_required_ok = 0`）→ `accepted` |
| B-18 | 0.4、5章 | 統括の MCP の道具の一覧に、再開（`resume`）・一時停止・取消しの道具がなく（道具の数は今と同じ）、統括の識別子で判子の API（`/api/stamps/*`）は使えない（Cookie なしで 401）。統括から取消しを実行する道がない（AC-039a） |
| B-19 | 2.7 | 一時停止中（`cli_failure`、起動記録はすべて終了済み）のチケットXと、製造中のチケットYを持つ台帳でハブを起動し直す：Xへの再開の判子が `accepted` で、製造の起動記録が1件でき、その起動の識別子で `post_message` が `existing_ticket_frozen` で拒否されない。Yへの `post_message` は今のとおり `existing_ticket_frozen`。もう一度ハブを起動し直すと、X（一時停止中でない）への `post_message` が `existing_ticket_frozen` |
| B-20 | 2.7.2 | 再起動の前の、一時停止でない（製造中の）チケット：再開の判子 → `existing_ticket_frozen`、一時停止の判子 → `existing_ticket_frozen`、取消しの判子 → `accepted`（状態 `cancelled`） |
| B-21 | 2.7.3 | ①製造の起動中に一時停止の判子 → 代役の `killProcessGroup` が `remaining > 0`（起動記録は `ended_at` が NULL、`revoke_reason = 'killed'`）→ 同じ台帳でハブを起動し直す：`operation_log` に `operation = 'boot_close_launch'`・`target = 'launch:<その起動の id>'` の行が1行でき、再開の判子が `end_unconfirmed_before_restart` で拒否。もう一度ハブを起動し直し、**新しい冪等キー**で再開の判子：同じく拒否（操作記録は増えない）。取消しの判子は `accepted` で、通知の要約に「ハブからは止められません」を含む。②判子を経ずに、未失効・未終了の起動記録を持つ一時停止中（`cli_failure`）のチケットの台帳を作ってハブを起動し直す：①と同じく操作記録ができ、再開が `end_unconfirmed_before_restart` で拒否。③前の版のハブが閉じた形（起動記録が `revoke_reason = 'hub_restart'`・`end_reason = 'killed'`・`ended_at = revoked_at`、操作記録なし）の行を持つ一時停止中のチケットの台帳：再開が `end_unconfirmed_before_restart` で拒否。④終了が記録済みで未失効だった起動記録だけを持つ一時停止中のチケット：操作記録はできず、再開は `accepted`。⑤No.22 と同じ時刻に始まった起動に `boot_close_launch` の操作記録がある台帳：再開が `end_unconfirmed_before_restart` で拒否 |
| B-22 | 2.9 | 判子の画面の HTTP：4本の API が、Cookie なしで 401、Cookie ありで判子のサービスへ渡り、拒否の区分に応じた状態コードを返す。`GET /api/tickets/:work_no` の応答に `pause` と `frozen` がある |
| B-23 | 3.4 | 確認スクリプト（`m28-*`）が型検査と lint を通る。#30 の共通の部品そのものの動き（`verify-m12.test.ts` が確かめる分）は重ねず、m28 が独自に持つ分と、部品への渡し方を確かめる。写しの領域（試験が作る一時フォルダーの根を `m28Layout(<根>)` に渡す。`/opt` の実物には触れない）で：①結果ファイル（`M28State`）の読み書きと、前の流しが終わっていないときの停止（終了コード1）と `--reset`（`config_before_sha256`・`config_after_sha256` が引き継がれる）、②集計、③出力に試験用の領域の外の絶対パス（実行時のホームディレクトリの値を含む）が出ない（m12 の A-24③ と同じ決め方：出力に現れる絶対パスが `/opt/noraneko-` で始まるものと、標準の実行ファイル `/bin/zsh`・`/bin/sh` だけ（Issue #30 の後の m12 の A-24③ と同じ決め方））、④ソースに `sudo` を最初の引数にする `spawn`・`exec` 系の呼出しがない、⑤`m28Layout()` の `M12.hubHome`・`testRepo`・`testMirror`・`mcpPort`・`uiPort`・`FILES.state` が、`m12Layout()` の同じ項目のどれとも等しくなく、`launcherBackup`・`workRoot`・`copilotModel` は等しい、⑥`sudoLines(m28Layout(<根>))` の行に m28 のハブの領域を `0700` にする行（`hubHomeChmodLine`）と、`.bak-verify` の控えを取る行と、`GeminiAPI/gemini-4-neon` を足す行があり、`m12` を含む場所が出ない、⑦1本目・2本目・3本目の出力で、`sudo` で始まる行どうしの間に空行がちょうど1行ある（`showSudoBlock` を通している）、⑧控えがあり m28 の結果ファイルに `config_before_sha256` が無いとき（m12 の試行の控えが残っている場合に当たる）、1本目が段1-2 で止まり、控えを取る行も設定を書き換える行も出さない。`.bak-m12` があるときは、それを戻す1行だけを出して止まる、⑨段1-3 の後、m28 のハブの領域の `passphrase` が `testPassphrase(流した日)` と同じで、2本目の段2-1 の出力にその値が1回だけ出て、結果ファイル・ハブの設定・指示文には出ない、⑩一覧に残りがあるとき、段1-5 と段2-1 がどちらも止まって `workAreaViewLine`・`workAreaEraseLine` の行を出し、2本目はハブを起動しない。残りが無ければ止まらない、⑪段3-3 のうち、『片付け』の見出しより後の出力が `cleanupItems(m28Layout(<根>), restorable)` の並びと同じ（`WORK_AREA_NOTE` が消す行より前）。見出しより前に、一覧を取る1行と、残りの名前の表示がある、⑫ポート 47110 又は 47111 を待ち受けておくと、1本目・2本目の `--reset` は何も消さず終了コード1 |
| B-24 | 全体 | 既存のテストがすべて通る（`npm run check` の終了コード0に含む） |

### 4.2 実機（監督の操作）

実機の確認（J-01〜J-09）は、Issue #33（回答のための起動の指示文の不具合）が直るまで流さない。Issue #33 で `m28-*` に編成を替える手段が入る予定（首席統括担当の伝達、2026-12-11）。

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
| J-04 | Aの遷移の記録に、J-01 の後の No.22・操作 `stamp_resume`・`to_state = 'building'` の行があり、承認記録 `resume_command` の入力の `checked_clones` の製造の枠の `dirty` が `true` 又は `false`（`null` は不合格）。かつ、その後の「監督の指令で再開しました」の通知の要約の製造の枠の語（「製造の枠：あり」又は「製造の枠：なし」）が、`true` なら「あり」、`false` なら「なし」で、承認記録の値と一致する |
| J-05 | Aの製造の枠の起動記録のうち、`id` が L1 より大きく、`started_at` が J-04 の No.22 の遷移の時刻以後（同じ時刻を含む）で、`purpose = 'work'`、世代が L1 より大きく、`revoke_reason = 'delivered'` のものが1件以上ある（その最初のものを L2 とする） |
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
| 判断9 | 納品の後処理の途中で止めた場合（2.4.1） | 終わるまで再開を拒否する。作業ブランチの更新の失敗、検査の途中でのハブの再起動、判定に使える検査の結果がない（検査の基盤の失敗、検査の行がない）場合は、取消しだけができる | 再開のときに、作業ブランチの更新・検査をやり直す処理を作る（量が増える） |
| 判断10 | 監督の判子の後の、監督への後追いの通知（2.10） | そのまま残す（判子の通知と重なることがある） | 監督の判子による一時停止では、後追いの通知を出さない（`state-machine.ts`・`events.ts` に分岐を足す） |

判断1〜10 は、すべて推す案のとおり（監督 2026-12-11「条件つきで承認」。読みは 0.2）。

## 10. 先送り（残したこと）

この Issue で残したものは Issue #36 にまとめて起票されている。

- 統括の MCP `resume`（表内切替え PR-215 の後）と、統括の取消しの提案（propose）。REQ-023 のうちこの部分と AC-040b は今回の未充足。
- 停止の理由の解消の確かめ（利用枠、認証切れなどを起動係へ問い合わせる。質問2 の B）。今のコードはそれらの理由を入れない。
- 対象版の再照合と No.23 への移り（BR-016、PR-217）、外部操作の照合（PR-219）。
- 取消しでの作業クローンの破棄と、本線の写しの参照の削除（BR-028、AC-030）。
- 「終了を確認した」を記録するハブ機上のコマンド（DQ-15）。それまでは、終了未確認の枠の再開は拒否のまま。再起動のときに閉じた起動記録（2.7.3）が残るチケットは、取消しだけができる。
- **残る穴**：終了が記録された後に `blockedSlots`（メモリ）だけで止めていた枠は、ハブの再起動で `blockedSlots` が消え、2.7.3 の条件にも当たらないため、再開が通る。個人用の規模なので潰さない。`blockedSlots` を台帳に持つことと併せて先送り。
- **残る穴（前の版の台帳）**：この Issue より前の版のハブの起動の処理で、納品・判定で失効済みのまま未終了だった起動記録は、2.7.3 の (b) に当たらない。そのチケットが前の版のうちに別の起動の障害で一時停止になっていれば、再開が通る。起こりにくく、残ったプロセスの識別子は失効済みなので潰さない。
- 実装の独立レビューの R-1（P0）：起動係がプロセスグループを回収できず終端の合図なしで閉じたとき、起動係の口（`src/hubgit/launcher-port.ts`）が停止の再試行の結果を捨てて `internal` を返し、ハブが `launch_failed` として閉じるので、`blockedSlots` に入らず再開が通る。起動係の口の直しが要るので、この Issue では直さず残る穴とする。 Issue #34 で起票した。
- B-23⑪ の後半を確かめる試験が無い（未検証）。`test/hubgit/verify-m28.test.ts` に、残りがある場合の段3-3 の試験を足す。
- 検査一式がたまに落ちる件：製造担当が検査一式で1回、`test/hub/e2e.test.ts` の Issue5-A-06 の待機の時間切れを見た。流し直しで通り、原因は調べていない。Issue #35 で起票した。
- 実装の独立レビューの R-6 のサーバーの側：`stamp-check` のクローンの照会の間に別の画面で再開・再停止すると、古い差分と新しい遷移の通番の組が返りうる。照会の前後で遷移の通番とクローンの参照先が一致することを確かめる直しは、先送りとする（画面の側の直しは済み）。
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


## 再レビューの反映（版0.3）

| 指摘 | 重大度（統括の評価） | 対応 |
|---|---|---|
| 1 `pgid` 未設定の停止が遅れて走る間に印が外れる | P1 | 直した。2.6 の「停止の処理中」を `stoppingTickets` と `stoppingLaunches`（停止の結果が出るまで残る）の2つで持つ。起動記録の INSERT のトランザクションでも `blockedSlots` を見る（2.6 の5）。B-04 に `startedGate` の筋書きを足した |
| 2 No.22 と同じミリ秒の起動を漏らす | P1 | 直した。2.7.3 の順11 の時刻の絞り込みをやめ、絞り込みを外して困る筋書きがないことを書いた。B-21 に新しい冪等キーと⑤を足した |
| 3 前の版が閉じた起動記録に操作記録がない | P2 | 直した。順11 に前の版の形 (b) を「又は」で足した。実物（`hub.ts` の UPDATE は最初の版から同じ形）で確かめ、足りない場合（納品で失効済み・未終了）を10章に書いた。B-21③ |
| 4 後処理中は鍵で `stop_in_progress` に先に当たる | P1 | 直した。2.4.1 の表を実際の動きに合わせた。B-17 を `stop_in_progress` と後処理の後の再開に直し、順12・13 は B-17b で個別に確かめる |
| 5 判定に使える検査の結果がない場合 | P1 | 直した。順13 を `submit_verdict` と同じ条件にした（不合格は通す）。判断9 の文に1句足した（向きは変えていない）。B-17b |
| 6 停止の理由の上書き | P2 | 直した。2.6 に「先に求めた理由を保つ」と、求めた後の終了は `killed` を書いた。B-02b③ |
| 7 起こす仕事の行の照合の位置 | P2 | 直した。2.6 の6 を状態の照合より前に置いた。B-03③ を作れる順で書き直した |
| 8 同時刻の比べ方と B-09 | P2 | 直した。2.4 に `>=` を明記した。B-09 を既存の不合格の経路で作る形にし、逃げ道を外した |


## 設計承認の後の変更（版0.6 で提案、版0.8 で本文へ反映。監督の承認 2026-12-11）

第1段の検収とレビューで、本文の文があいまい、又は実装できない形だった所の直し。版0.6 で案として足し、監督の承認（2026-12-11「承認のみ、マージは自分で」。0.2）を受けて、版0.8 で本文（2.2 の2・6、2.3.2 順7・4、2.5、2.10、4.1 の B-05b・B-07・B-10・B-12・B-13、4.2 の J-04）へ反映した。下の表は変更の記録として残す。

| 番号 | 箇所 | いまの文 | 改める文（案） | 理由 |
|---|---|---|---|---|
| C-1 | 2.3.2 順7、4.1 B-10 | 「`precondition`／`pause_reason_unresolved`（`detail.reasons` に今の理由の一覧）」。B-10「`pause_reason_unresolved`（`detail.reasons` に2つ）」 | 2.3.2 順7：「`precondition`／`pause_reason_unresolved`。操作記録（`operation_log`）の `detail.reasons` に今の理由の一覧を残し、応答のメッセージの文にも理由を書く。応答の型は変えない」。B-10：「`pause_reason_unresolved` で拒否され、その拒否の操作記録の `detail.reasons` が `["cli_failure","quota"]`、応答の `rejection.message` に `quota` を含む」 | 応答の `Rejection`（`src/contracts/envelope.ts` 34〜43行）は `.strict()` で、`category`・`condition`・`message`・`current_state`・`current_target`・`revoke_reason` だけを持ち、`detail` が無い。3.1 は `envelope.ts` を変える箇所に挙げていない。画面は `stamp-check` の `pause_reasons`（`src/contracts/ui-api.ts` 209行）で理由の一覧を出せるので、拒否の応答に配列が無くても監督は理由を見られる。ほかの案（`Rejection` に任意の `detail` を足す）は、MCP と画面の API の共通の型（`makeEnvelope`）の変更になり、すべての道具の応答の取決め、`src/ui/index.ts` の拒否の組立て、既存の試験の期待値に響くので推さない |
| C-2 | 4.1 B-12（同じ句を引く B-07、B-13、4.2 J-04） | B-12「通知の要約に『追跡済みファイルの未コミット差分：あり』」ほか、「あり」「なし」「不明」を句の直後に置く形 | 「通知の要約に『追跡済みファイルの未コミット差分：』があり、その後に、対象の枠について『<枠の名前>の枠：あり』（又は『なし』『不明』）がある（例：『追跡済みファイルの未コミット差分：設計の枠：なし、製造の枠：あり、検収の枠：不明』）」。B-07・B-13 は「『追跡済みファイルの未コミット差分：』を含む」、J-04 は「通知の要約の製造の枠の語（『製造の枠：あり』又は『製造の枠：なし』）が承認記録の値と一致する」 | 本文 2.3.2 の4 と 2.5 は「各枠の」差分を書くと決めており、条件の文の「句の直後に1語」の形と食い違う。条件を緩める直しではなく、本文と条件の文の食い違いを解く直しである（枠ごとの値が承認記録と一致することは、引き続き求める） |
| C-3a | 2.2 の6、2.3.2 の4、2.5、2.10 | 2.2 の6「作業番号 …：監督の指令で一時停止しました…」（先頭は作業番号）。2.3.2 の4・2.5「要約は固定の句『…』で始め」 | 3つとも「要約は『作業番号 <作業番号>：』に続けて、固定の句（『監督の指令で一時停止しました』『監督の指令で再開しました』『監督の指令で取り消しました』）を置く」。試験の数え方（2.10）は「要約に固定の句を含む」のままで変わらない | 本文の中で先頭の決め方が食い違っている。ほかのハブの通知（`notifyWakeFailed` など）も作業番号で始まるので、それに揃える |
| C-3b | 2.2 の2、2.5 | 理由（最大4000字）を通知の要約に載せる。長さの扱いの決めが無い | 「監督が入力した理由の文を載せる所（一時停止は監督名義の `command` の投稿だけ。取消しは `command` の投稿と通知の両方）では、理由を先頭から200字までとし、超える分は切って末尾に『…』を付ける。全文は承認記録の入力に残る」。試験を1件足す（B-05b。4.1 の文のとおり）（版1.0 で D-3 により記録の文を本文に合わせた） | ハブの `insertPost`（`src/hub/state-machine.ts` 40行）は要約の長さを縛らないが、担当・統括が投稿する要約の取決め `Summary`（`src/contracts/common.ts` 17行）は500字以内で、盤面の要約はこの長さを前提に読まれる。200字なら、作業番号・固定の句・止める起動・各枠の差分を足しても500字に収まる |


## 実装の独立レビューの指摘による補足

本文の取決め（4.1 の条件の表）は、C-1〜C-3b と B-05b のほかは変えていない。実装の独立レビュー（Codex GPT Sol）の指摘のうち、直したものと足した試験を記録する。直しのコミットは `60319ec`。直さなかったもの（R-1、R-6 のサーバーの側）は10章に書いた。R-12 は後で直した（下の表）。R-10 は C-3a・C-3b で扱った。

| 指摘 | 重大度 | 直した中身 | 足した・強めた試験 |
|---|---|---|---|
| R-2 終了済みで未失効の識別子が判子で失効しない | P0 | 一時停止・取消しの判子で、`revoked_at IS NULL` の行をすべて失効させる（終了済みの行の `revoke_reason`・`end_reason` は保つ。2.2 の4 のとおり） | B-02c |
| R-3 停止の照会が重なると、先に返った処理が印を外す | P1 | 同じ起動への停止の照会を1本にまとめ、走っている照会を待つ。停止の呼出しが例外で終わったときも終了未確認として扱ってから印を外す | B-04b、B-04c |
| R-4 段Bの例外で冪等キーが `in_progress` に残る | P1 | 段Bも冪等の記録を閉じる例外の処理に含める | B-06c |
| R-5 取消しの確定の後に「一時停止しました」の通知が出る | P1 | クローン作成の失敗を記録するトランザクションで今の状態を先に読み、終端なら一時停止の通知を出さない。`createClone` の例外も作成の失敗として扱う | B-15c |
| R-6 画面で別のチケット・別の世代の確認内容を判子に使える（画面の側） | P1 | 理由と操作欄を作業番号にひもづけ、選んだチケットを変えたら前のボタンを無効にする | なし（画面の試験は無い） |
| R-7 確認の API が遅いとボタンが出ない | P1 | 確認の結果が届くまで操作欄を差し替えず、判子の結果を詳細の再描画と別に保つ | なし（画面の試験は無い） |
| R-8 HTTP が設計書の入力の拒否の条件名を返さない | P2 | 判子の HTTP の経路で `invalid_pause_input`・`invalid_resume_input`・`invalid_cancel_input` を返す | `test/ui/http.test.ts` の B-22 に条件名の照合を足した |
| R-9 判定済みかの基準に、最新の遷移と違う行を使う | P2 | `slotDeliveredInCurrentTurn` を、No.22 を除いた `seq` が最大の遷移の時刻で比べる形にする | B-09b |
| R-11 B-21① が再々起動の後に条件を判定し直していない | P1 | 試験で、起動ごとに違う冪等キーを渡す | B-21①（強めた） |
| R-13 B-12・B-13・B-15b・B-16 に誤った実装でも通る検査がある | P2 | 表示の後に代役の値を変える場合、元のクローンの行が残ること、通知の宛先が統括・監督の両方であることを照合する | B-12、B-13、B-15b、B-16（強めた） |
| R-12 B-02b③ が期限切れのタイマーそのものを通らない | P2 | 期限を短くした環境で、停止の応答を止めたまま本物のタイマーを発火させる形に試験を直した（コミット `1ff0fa6`） | B-02b③（直した） |

2回目の実装の独立レビュー（Codex GPT Sol）の指摘の扱いと、直しのコミット。

| 指摘 | 重大度 | 扱い・直した中身 | 足した・強めた試験 | 直しのコミット |
|---|---|---|---|---|
| A-1 一覧の取得に失敗しても「残りなし」になる | P0 | 直した。一覧を取る行は、`sudo find` が成功したときだけ完成の名前のファイルになる形にし、完成の名前が無ければ止まる | B-23⑩補（A-1） | `64e346b` |
| A-2 ハブの領域・試験用のリポジトリのシンボリックリンク等 | P0 | 一部を直した：1本目の `--reset` は共有の根の下の本線の写しを消さない。ハブの領域・試験用のリポジトリがシンボリックリンクなら、各本は最初の書込みの前に止まる。段1-2 は権限（0700）の確かめより前に結果ファイルを書かない。残りは直さない | B-23補（A-2）3本 | `64e346b` |
| A-3 `passphrase` が無くなるとハブの乱数の合言葉を表示する | P1 | 直した。合言葉のファイルが無い・準備の値と違うとき、2本目はハブを起動せず、値を表示せずに止まる | B-23⑨補（A-3） | `64e346b` |
| A-4 60秒の観測が Enter の後まで始まらない | P1 | 直した。判子の遷移が見つかった時点から観測を始め、Enter が遅くても不合格にしない | B-23補（A-4） | `64e346b` |
| A-5 再開の後、Enter の前に納品・終了すると段2-8 が進まない | P1 | 直した。J-05 は、再開より後の製造の起動のうち条件を満たすものがあれば合格とする（D-4） | B-23②補（A-5） | `64e346b` |
| A-6 J-03・J-08 が観測と台帳の L1・L3 を照合しない | P0 | 直した。観測を台帳の L1・L3（起動の id・`pgid`）と判子の時刻に結び付けて判定する | B-23②補（A-6） | `64e346b` |
| A-7 作業番号が台帳に無いとき必須項目が「未実行」のまま | P0 | 直した。「未実行」になった場合は終了コード1で、`finished` を立てない | B-23②補（A-7） | `64e346b` |
| A-8 段2-1 で止めた後の流し直しの案内 | P1 | 直した。ハブを起動する前の点検で止まったときは記録を残さず、2本目だけを流し直せる形に決めた | B-23⑩（段2-1 で止まる場合の照合を強めた） | `64e346b` |
| A-9 B-23③・⑫ の試験 | P2 | 試験の強化は直した（`--reset` が止まったとき、設定・合言葉・ログ・試験用のリポジトリ・写し・台帳・結果ファイルが残ること）。`/bin/sh` の許可は D-1（承認待ち） | B-23⑫補（A-9） | `64e346b` |
| B-1 `createClone` の Promise が拒否されたとき | P1 | 直した。作業クローンの作成の呼出しが例外で終わったときも、失敗の結果と同じく一時停止にする | B-15d | `2f847ad` |
| B-2 画面で、Aの遅い応答がBの表示を書き換える | P1 | 直した。判子の応答を、送ったときの作業番号と照らしてから表示に使う（`src/ui/page.ts`） | なし（画面の試験は無い） | `2f847ad` |
| B-3 `stamp-check` が5秒より遅いと操作欄が出ない | P1 | 直した。遅い確認の応答を捨てず、届くまで操作欄を保つ（`src/ui/page.ts`） | なし（画面の試験は無い） | `2f847ad` |
| B-4 終了済み・未失効の行の失効 | P2 | 直した。判子の失効で `revoke_reason` を `COALESCE(revoke_reason, 'killed')` にし、既にある理由を保つ（`src/hub/stamps.ts`） | B-02c（強めた） | `2f847ad` |
| B-5 B-02b③ の試験の待ち方 | P2 | 直した。停止の応答を止めた後の待ち方を直した | B-02b③（直した） | `2f847ad` |
| B-6 C-3b の記録と B-05b | P2 | D-3（承認待ち）。あわせて B-05b の試験の所見を直した | B-05b（直した） | `2f847ad` |
| B-7 B-12 の通知の照合が宛先を見ない | P2 | 直した。通知の照合で宛先（統括・監督）も見る | B-12、B-15 ほか（強めた） | `2f847ad` |
| 検収の未検証 B-03③ | ― | 試験で鍵を取る順を決めて、両方の順を流す形にした（本体に試験用の口は足さない） | B-03③（両方の順） | `2f847ad` |


## 設計承認の後の変更 その2（版0.9・0.10 で提案、版1.0 で本文へ反映。監督の承認 2026-12-11）

第2段の検収とレビューで出た、文どうしの食い違いの直し。監督の承認（2026-12-11「すべて案のとおり」。0.2）を受けて、版1.0 で本文（4.1 の B-23③・⑪、4.2 の J-05、末尾の C-3b の記録）へ反映した。下の表は変更の記録として残す。

| 番号 | 箇所 | いまの文 | 改める文（案） | 理由 |
|---|---|---|---|---|
| D-1 | 4.1 B-23③ | 「出力に現れる絶対パスが `/opt/noraneko-` で始まるものと `/bin/zsh` だけ（m12 の A-24③ と同じ決め方）」 | 「出力に現れる絶対パスが `/opt/noraneko-` で始まるものと、標準の実行ファイル `/bin/zsh`・`/bin/sh` だけ（Issue #30 の後の m12 の A-24③ と同じ決め方）」 | 3.4.1・3.4.2 が使うと決めた共通の部品の控えを取る行（`backupTakeLine`。`src/hubgit/verify/m12-common.ts` 538〜540行）は `sudo /bin/sh -c …` で、`/bin/sh` を必ず含む。Issue #30 で直した後の A-24③（`test/hubgit/verify-m12.test.ts` 169〜175行）も `/bin/zsh`・`/bin/sh` を許している。「m12 の A-24③ と同じ決め方」という本文の意図に、括弧の中を揃える直しで、許す範囲を標準の実行ファイル1つ分広げるだけである |
| D-2 | 4.1 B-23⑪ | 「段3-3 の出力が `cleanupItems(m28Layout(<根>), restorable)` の並びと同じ（`WORK_AREA_NOTE` が消す行より前）」 | 「段3-3 のうち、『片付け』の見出しより後の出力が `cleanupItems(m28Layout(<根>), restorable)` の並びと同じ（`WORK_AREA_NOTE` が消す行より前）。見出しより前に、一覧を取る1行と、残りの名前の表示がある」 | 3.4.1 の段3-3 は「一覧を取る1行を示して読み、残りの名前を表示してから、消す行を示す」と決めており、条件の文の「段3-3 の出力の全体が `cleanupItems` の並び」と両立しない。本文 3.4.1 に条件を合わせる直しである |
| D-3 | 末尾「設計承認の後の変更」の C-3b の行（記録） | 箇所「2.2 の6、2.5（理由を通知に載せる所）」。改める文「通知の要約に載せる理由は、先頭から200字まで…」。試験「B-05b：4000字の理由で一時停止の判子を押すと、通知の要約の理由の部分が200字＋『…』」 | 箇所「2.2 の2、2.5」。改める文「監督が入力した理由の文を載せる所（一時停止は監督名義の `command` の投稿だけ。取消しは `command` の投稿と通知の両方）では、理由を先頭から200字までとし、超える分は切って末尾に『…』を付ける。全文は承認記録の入力に残る」。試験は 4.1 の B-05b の文のまま | 本文 2.2 の6 の一時停止の通知の要約は「（理由：supervisor）」（停止の理由の種類）で、監督が入力した理由の文を載せない。実物（`src/hub/stamps.ts` の `clipReason`。一時停止の `command` の投稿、取消しの `command` の投稿と通知の3か所で使う）も、本文と 4.1 の B-05b の文（「`command` の投稿と、取消しの通知の要約の理由の部分」）も、この形である。C-3b の記録の文だけが「一時停止の通知でも切る」と読めるので、記録を本文に合わせる。B-05b の条件の文は変えない |
| D-4 | 4.2 J-05 | 「Aの製造の枠に、J-04 の遷移より後に始まった起動記録 L2 があり、`purpose = 'work'`、世代が L1 より大きく、`revoke_reason = 'delivered'`」 | 「Aの製造の枠の起動記録のうち、`id` が L1 より大きく、`started_at` が J-04 の No.22 の遷移の時刻以後（同じ時刻を含む）で、`purpose = 'work'`、世代が L1 より大きく、`revoke_reason = 'delivered'` のものが1件以上ある（その最初のものを L2 とする）」 | No.22 と同じミリ秒に始まる起動がありうる（B-21 の再レビューの指摘と同じ）。また、再開の後に回答用の起動が先にあっても、条件を満たす起動を見落とさないため（実装 `m28-3-check.ts` はこの形） |

版0.9 で、承認の手続きを経ずに本文を直した記録の訂正2点（検収担当の指摘。本文は今のまま）。追認（監督 2026-12-11「すべて案のとおり」）：

| 箇所 | 前の文 | 今の文 | 理由 |
|---|---|---|---|
| 3.4 の編成の表の検収のモデル | 「`GeminiAPI/gemini-4-neon`（`m28-common.ts` の定数 `M28.copilotModel` の1か所に置く。`M12.copilotModel` は import しない）」 | 「`GeminiAPI/gemini-4-neon`（`m28-common.ts` の定数 `M28.copilotModel`。値は `m12-common.ts` の `M12.copilotModel`（Issue #30 で `GeminiAPI/gemini-4-neon`）を指す別名とし、値を二重に書かない。3.4.2）」 | 版0.7 の 3.4.2 が「別名」と決め、実装もその形で、3.4 の表と食い違っていた。値と編成は変わらない |
| 3.4.1 の通しの前の点検で、残りがあるときに出す行 | 「中身を見る行（`sudo ls -la <場所>`）と、全部を消す行（`sudo find … -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +`）を示す」 | 「中身を見る行と全部を消す行を、共通の部品 `workAreaViewLine`・`workAreaEraseLine`（3.4.2）で示す。実物の行は `sudo find … -mindepth 1 -maxdepth 1 -print` と `sudo find … -mindepth 1 -maxdepth 1 -exec rm -rf {} +`」 | 3.4.2 と B-23⑩ が共通の部品をそのまま使うと決めており、3.4.1 の行の例と食い違っていた。見る・消す範囲は変わらない |


## 検収の結果

| 項目 | 結果 |
|---|---|
| 対象の先頭 | `64e346b` |
| 自動（4.1）の41項目（最初の判定） | 合格39・不合格0・未検証0・判断保留2（B-23③・B-23⑪。設計書の中の文の食い違いによる） |
| B-23③（D-1 の反映の後の判定） | 合格。改めた文（`/opt/noraneko-` で始まるものと `/bin/zsh`・`/bin/sh` だけ）と試験の照合が一致。2本目の出力は段2-2 の最初の Enter までしか見ていないが、条件の文が見る範囲を決めていないので合否に関わらない（段2-3 より後の生の出力そのものは、試験で確かめていない） |
| B-23⑪（D-2 の反映の後の判定） | 未検証（合格に数えない）。前半（「片付け」の見出しより後が `cleanupItems` の並びと同じ、`WORK_AREA_NOTE` が消す行より前）は試験で確かめられている。後半（見出しより前に、一覧を取る1行と残りの名前の表示がある）を照合する試験が無い（試験の筋書きが残りの無い場合だけ）。実装（`src/hubgit/verify/m28-3-check.ts`）は文のとおりであることを、検収担当がコードを読んで確かめた。残りがある場合と無い場合の試験を足せば判定できる。この Issue の枝ではコードを変えない決まり（`m28-*` は Issue #33 で変わる）なので、試験の追加は Issue #33 の側か、別の機会に回す |
| J-05 | 改めた文（D-4）と、3本目の判定の実装が合う（検収担当の所見。実機では未検証） |
| 最終の集計（判定し直しの対象：`main` の `9f5cc77`。コードと試験は `64e346b` と同じことを検収担当が `git diff` で確かめた。設計書は版1.0） | 自動の41項目のうち、合格40・不合格0・未検証1（B-23⑪）・判断保留0。J-01〜J-09 は未検証（実機。数に入れない） |
| 実機（4.2）の J-01〜J-09 | 未検証（Issue #33 が直るまで流さない） |
