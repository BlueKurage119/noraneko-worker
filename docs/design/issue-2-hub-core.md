# Issue 2 設計書　ハブ本体（台帳、状態機械、MCP の窓口）

版0.1　状態：【設計案】（承認後も設計案として扱う）

## 0. この設計書について

### 0.1 位置づけ

[最初に作る範囲](first-build-scope-0.1.md)のハブ本体を対象とする。[Issue 1 の取決め](issue-1-contracts-scaffold.md)とその実体である `src/contracts/` を使う。状態・遷移・役割の根拠は[要件定義書](../requirements/noraneko-requirements-1.0.md)の表4-3・4-4・4-5。処理番号は[基本設計書](noraneko-basic-design-0.1.md)による。本書の実装方法は【設計案】とする。

### 0.2 監督が決めたこと（ヒアリングの結果）

| 番号 | 決定【確定】 |
|---|---|
| H1 | `src/hub/main.ts` まで作る。常駐、127.0.0.1 の HTTP による MCP 受付、台帳の初期化、設定・接続識別子・合言葉ファイルの扱いを含む。流れはメモリー内 MCP と起動係・Git の代役で自動試験し、実 HTTP の通し試験は軽い1本とする |
| H2 | `StampService` は Issue 2。判子の HTTP 受付と画面は Issue 4 |
| H3 | 起動予約はハブのメモリーに置く。DT-21 は作らない（P-12） |
| H4 | 同時起動の上限は設けない（P-13） |

### 0.3 読み替えと分担

| 項目 | この Issue での扱い |
|---|---|
| DD-17・PR-C09 | 台帳の確定後にメモリーの予約を渡す。再起動による予約の回復は範囲外 |
| PR-C01・PR-207 | 統括担当の接続識別子は Issue 1 の D-1 に従い既存ファイルを再利用する。監督の合言葉の作成・読込みはハブ、照合とログインは Issue 4 |
| PR-C06・PR-208・PR-217 | 主任3枠の通常ルートを実行する。独立レビュー記録、例外の判子、短縮ルート、対象版変更による自動差し戻しは先送り。対象版自体は受付時と完了判定時に検査する |
| PR-212・PR-218 | 監督以外の取込み証拠は Issue 1 の試行時の扱いに従い「取込み未確認」。連鎖の不整合はハブの受付停止で扱う。No.18 は表に収める |
| Issue 1 §4.2・No.17 | 上限到達の不合格を決定待ちにすると BR-011 を満たせないため、上限時の内部遷移も初回範囲とする案を推す（D-8）。段の形は Issue 1 と同じ |
| Issue 1 §5.5・表外モデル | 背後ベンダーを確定できず、DT-05 の枠の必須列と独立性判定を満たせないため `invalid_input` とする案を推す（D-5） |
| 起動係の操作 | 範囲書の6操作に Issue 1 の `writeFile` と `verifyInstructions` を加えた8操作をポート越しに扱う。実装は Issue 3 |
| PR-211 と Issue 1 §5.5 | 通常ルートの検査結果は検収担当の判断材料とする案を推す。宣言の時点では同一対象の検査が終了していることを要求する。必須検査の失敗を宣言時の拒否条件とする案との選択は §10 |

## 1. ファイル構成

| ファイル（`src/hub/` 以下） | 責務 |
|---|---|
| `index.ts`、`hub.ts` | ハブの組立てと公開口。設定、ポート、時計、乱数、MCP の接続先を注入する。受付停止と終了の管理 |
| `ledger.ts` | SQLite 初期化、行の検証、採番、トランザクション、冪等キー、操作記録 |
| `transition-table.ts`、`state-machine.ts` | 表の31行と、実行対象の前提照合・遷移記録 |
| `auth.ts`、`roster.ts` | 識別子と束縛、編成枠の選択、独立性 |
| `mcp.ts`、`operations.ts` | MCP 登録・共通受付、11本の業務処理 |
| `chain.ts`、`stamps.ts`、`board.ts` | 正規化と連鎖、監督用サービス、一覧・投稿の投影 |
| `jobs.ts` | 起動予約、ポート呼出し、検査、終了、完了判定 |
| `main.ts`、`http.ts` | 設定とファイル、常駐プロセス、MCP の HTTP、Issue 4 への接ぎ口 |

依存はハブから契約へ向ける。単体・結合試験は `test/hub/`、代役は `test/hub/fakes.ts`。本番の起動係、Git 操作、画面は各 Issue の接ぎ口に渡す。

## 2. 台帳と受付の共通手順

- `node:sqlite` の `DatabaseSync` をハブが1接続所有する。`foreign_keys=ON` と `busy_timeout=5000` を毎接続で指定し、ファイル台帳のみ WAL にする。空の台帳は `LEDGER_DDL` と `USER_VERSION` を同じトランザクションで適用する。既存は一致する版だけ開く。版0で表が残る場合も起動を止める。JSON 列は契約の対応スキーマで検証し、書込みには束縛付き SQL を使う。
- 設定上のプロジェクトを名前で追加・更新する。設定から外れた行は履歴として残し、新規起票・起動の対象を読み込んだ設定に限る。時刻は UTC の ISO 文字列、SQLite の真偽値は0・1。作業番号はトランザクション内で `MAX(work_seq)+1`、6桁以上にゼロ埋めし `DAMM_TABLE` の検査数字を付ける。入力でも検査数字を確認する。作業ブランチ名は `noraneko/<作業番号>`。
- 書込みを1接続で直列化し、判定と記録を `BEGIN IMMEDIATE` で囲む。外部の待ちをトランザクションに入れない。外部処理を要する変更はチケット単位で1件だけ進める。予約開始時と外部処理後の確定時で、状態・枠・世代・対象版が同じか再確認する。別キーの競合は `transient`、読取りは確定済みのスナップショットから返す。
- 受付順は認証、束縛の役割による `toolRoles` の照合、元の入力の構造、冪等キー、業務側の権限（主任、対象チケット、投稿の種類や作業番号など）、状態・ルート、対象版、個別の前提、差し戻し上限、スコープ、記録。既存の結果照会は状態の再判定を省く。監督の認証は Issue 4 がサービス呼出し前に済ませる。すべての成功・業務拒否を `makeEnvelope` で検証し、拒否には区分・安定した条件名・日本語の説明を入れる。版の不一致には可能なら現行版を添える。
- キーの範囲は DT-20 の `(caller_kind, caller_ref, idem_key)`。主体の組は下表に従う。検証済み入力からキーを除き、§6 の要約値を作る。同じキーで別内容または別操作は `idempotency_conflict`。同内容の確定は保存済み応答、実行中は `in_progress`。 `transient` と `not_accepting` は `retryable` で保存し、有効な識別子からの再試行で原子的に `in_progress` に戻す。認証・`toolRoles`・入力の形での拒否、既存キーとの衝突、失効中の新規実行拒否は DT-22 だけに記録し、DT-20 を上書きしない。 `register` の反復は値の一致で扱う。
- 外部処理に入る前に `in_progress` を確定する。元の呼出しは結果の確定を待つ。同キーの並行呼出しには直ちに `in_progress` を返す。切断後も着手済み処理の結果は確定し、再照会できる。試行ではポート側の時間上限と並行排他で足りるため、55秒で切り離すタイマーと専用の待機機構は設けない。業務記録・遷移・通知・応答の確定は同じトランザクションとする。ただし納品後のブランチ更新は §7.2 の順とする。拒否は業務記録を変えず、DT-20 と DT-22 に記録する。
- DT-22 は受付の結果とポート処理の成否を追えるよう、主体・操作・対象・結果・条件名を記録する。主体は下表に従う。確定応答の照会では業務記録を増やさず、操作記録には照会として残す。識別子・合言葉・外部エラーの生文・環境変数・投稿本文を操作記録に入れない。

| 主体 | `caller_kind` | `caller_ref` | 記録先 |
|---|---|---|---|
| 統括担当 | `orchestrator` | `orchestrator` | DT-20・DT-22 |
| 担当 | `launch` | 起動行IDの10進文字列（接頭辞なし） | DT-20・DT-22 |
| 監督 | `ui` | `supervisor`（セッションをまたいで共通） | DT-20・DT-22 |
| ハブ内部 | `hub` | `hub` | DT-22 |
| 認証前・認証失敗 | `unknown` | `anonymous` | DT-22 |

| 境界 | 拒否区分 |
|---|---|
| Damm の検査数字誤り、設計納品で `design` 欠落、製造納品で `design` 指定、空の `DeliveryReport.summary` | `invalid_input` |
| 正しい作業番号で対象なし（`StampService.getTicket`・`getBoard` を含む） | `precondition` |
| 判定対象の検査未終了、検査基盤の失敗 | `precondition` |
| 設計納品後の作業ブランチ更新未済での承認依頼 | `transient` |
| 追記時の連鎖不整合 | `not_accepting`。業務トランザクションを巻き戻し、別の操作記録に検出箇所を残して変更受付を停止 |

## 3. 状態機械

### 3.1 表の書式と実行方法

状態は表4-3 に対応する `TicketState` の12値。後掲の表では、遷移元が複数なら配列、固定の遷移先は `{kind:'states',states:[…]}` とする。N は通常、M は軽微、S は検収省略、全は N/M/S。非終端は `TerminalState` を除いた10状態。 `操作@実行者` は `steps` の組で、末尾は `commit`、先行する `[記録]` は `record`。回数欄は `none`、`increment`、`reset` に対応する。スコープと実行欄はそれぞれ `checksScope`、`inFirstScope`。処理欄には `PR-` を補う。前提欄を `note` に写す。

同じ番号に複数の操作・実行者の選択肢がある場合、表に示す代表の組を `steps` に入れ、選択肢は `note` に残す（§10）。実行欄が「可」の行は表の照合と個別のガードを経て実行する。「表」はデータ検証の対象で、窓口から実行しない。No.4 の設計納品、No.11・12 の不合格は先行記録であり、遷移番号を付けない。合格も検収中のまま記録する。No.29 は初回受注に同じ状態への遷移を記録する。

遷移処理は `TransitionTable.parse` 済みの行を取り、現在の値と許可された操作・主体・ルートを照合する。可変の遷移先は入力に任せず、操作のガードで絞る。次の状態・スコープ・回数をチケットに保存し、DT-04 に前後の値、主体、根拠の種類とID、全体通番とチケット内通番を残す。 `tickets.last_transition_seq` は DT-04 の全体通番。起票時はチケットを一時値0で挿入し No.1 の追記後に同じトランザクションで置換する。遷移ごとにハブ名義の通知を投稿する。検収の不合格で先に加算した回数は No.11・12 で再加算しない。No.11・12 の `from_return_count` と `to_return_count` は決定時の回数（加算済み）で等しい。No.17 では同じ受付内の加算前と加算後を記録する。

| No. | `evidence_kind` | `evidence_ref` |
|---|---|---|
| 1・2・29 | null | null |
| 4 | `approval_request` | DT-10 の依頼ID |
| 5・6 | `approval_record` | 判子の DT-11 通番 |
| 8 | `delivery` | DT-12 の製造納品ID |
| 11・12・17 | `verdict` | DT-12 の不合格判定ID |
| 13 | `approval_record` | 有効な検収合格の DT-11 通番 |
| 14 | `merge_evidence` | マージコミット |

ID と通番は10進文字列で保存する。表のみの行は DT-04 に追記しない。

### 3.2 表4-4 の31行

| No. | 元 → 先 | steps | ルート | 回数 | スコープ | 処理 | 実行 | 前提・選択肢 |
|---|---|---|---|---|---|---|---|---|
| 1 | none → opened | post_contract@orchestrator | 全 | none | 否 | 201 | 可 | 起票時のルートは通常。子は下請け承認済みの permitted_subcontractor と系譜の条件 |
| 2 | opened → designing | claim_contract@slot_assignee | N | none | 否 | 203 | 可 | 設計枠割当て、クローン作成済み、枠ごとに排他 |
| 3 | opened → building | claim_contract@slot_assignee | M/S | none | 否 | 203 | 表 | 短縮承認済み。直轄なら orchestrator |
| 4 | designing → awaiting_design_approval | [記録] submit_deliverable@design_lead → submit_approval_request@orchestrator | N | none | 否 | 204/206 | 可 | 設計納品版、依頼の4項目、必須時のレビュー結果 |
| 5 | awaiting_design_approval → building | stamp_design_approval@supervisor | N | none | 否 | 207 | 可 | 全回答、編成表、承認スコープ、表示版の一致 |
| 6 | awaiting_design_approval → designing | stamp_design_approval@supervisor | N | none | 否 | 207 | 可 | 差し戻しの判子と理由、回数加算なし |
| 7 | building → post_build_review | submit_deliverable@build_lead | N | none | 是 | 204 | 表 | 製造後監修あり、統合済み、スコープ内 |
| 8 | building → accepting | submit_deliverable@build_lead | N/M | none | 是 | 204 | 可 | 監修なし又は軽微、統合済み、スコープ内 |
| 9 | building → awaiting_merge | declare_mergeable@orchestrator | S | none | 是 | 211 | 表 | 検査合格・同じ差分への最終判子、先頭一致、必須時のレビュー、スコープ内 |
| 10 | post_build_review → accepting | stamp_post_review_done@supervisor | N | none | 是 | 208 | 表 | 監修完了、スコープ内 |
| 11 | accepting → building | [記録] submit_verdict@accept_lead → decide_return@orchestrator | N/M | increment | 否 | 209/210 | 可 | 不合格記録時に加算、上限未満、戻り先が製造 |
| 12 | accepting → designing | [記録] submit_verdict@accept_lead → decide_return@orchestrator | N | increment | 否 | 209/210 | 可 | 不合格記録時に加算、上限未満、設計承認を失効 |
| 13 | accepting → awaiting_merge | declare_mergeable@orchestrator | N/M | none | 是 | 211 | 可 | 有効な合格と先頭の一致、必須時のレビュー、スコープ内 |
| 14 | awaiting_merge → done | hub_merge_check@hub | 全 | none | 否 | 212/205 | 可 | 合格版と取り込んだ先頭が一致し監督の証拠あり。子は report_child_merged@parent_assignee と祖先照合 |
| 15 | awaiting_merge → building, designing | stamp_return@supervisor | 全 | none | 否 | 208 | 表 | 通常のみ設計中へ。stamp_additional_change を選ぶ場合は reset |
| 16 | building, post_build_review, accepting → building, designing | stamp_additional_change@supervisor | 全 | reset | 否 | 208 | 表 | 追加変更の指令。通常のみ設計中へ |
| 17 | accepting → escalated | hub_return_limit@hub | N/M | increment | 否 | 209 | 可 | 不合格記録で加算した結果が上限以上。決定を待たない |
| 18 | 非終端 → escalated | hub_detect@hub | 全 | none | 否 | 212/218/406 | 表 | 範囲外、監督以外の取込み、台帳不整合 |
| 19 | escalated → designated_non_terminal | stamp_escalation_decision@supervisor | 全 | none | 否 | 208 | 表 | 指定先は非終端で、その状態の対象版等の前提を満たす |
| 20 | 非終端（paused を除く）→ paused | hub_pause@hub | 全 | none | 否 | 214 | 表 | 障害時。監督の場合は stamp_pause。停止前の状態を保持 |
| 21 | awaiting_merge, escalated → done | stamp_manual_done@supervisor | 全 | none | 否 | 213 | 表 | 取込み未確認又は主体不明、理由と対象版を記録 |
| 22 | paused → paused_from | resume@orchestrator | 全 | none | 否 | 214/208 | 表 | 表内切替え後。監督は stamp_resume。停止理由解消・外部照合・対象版有効。版失効時は No.23 相当 |
| 23 | building, post_build_review, accepting, awaiting_merge, awaiting_scope_extension → awaiting_design_approval, accepting, building | hub_target_change@hub | 全 | none | 否 | 217 | 表 | 設計変更は設計承認待ち。合格後の追加は検収中、検収省略は最終判子を失効して製造中 |
| 24 | 非終端 → cancelled | stamp_cancel@supervisor | 全 | none | 否 | 208 | 表 | 統括担当は提案のみ |
| 25 | building, post_build_review, accepting → awaiting_scope_extension | hub_scope_end@hub | 全 | none | 否 | C07 | 表 | No.7〜10、13 のうち承認スコープだけ不足。元と次の状態を保存 |
| 26 | awaiting_scope_extension → recorded_next | stamp_scope_extension@supervisor | 全 | none | 否 | 208 | 表 | 拡張先が次の状態を含み、次の遷移の他条件も満たす |
| 27 | building → building | submit_deliverable@build_lead | S | none | 否 | 204 | 表 | 統合済み。取込みと検査起動、検査結果と最終判子を待つ |
| 28 | post_build_review → post_build_review | submit_deliverable@build_lead | N | none | 否 | 204 | 表 | 監督指摘への修正 |
| 29 | building, accepting → building, accepting | claim_contract@slot_assignee | 全 | none | 否 | 203 | 可 | 遷移元と同じ先のみ。当該相の有効な枠、クローン作成済み、排他 |
| 30 | building → paused | report_blocked@build_lead | 全 | none | 否 | 205 | 表 | 統合不能・続行不能の構造化理由、監督へ通知 |
| 31 | awaiting_merge → building | [記録] report_blocked@parent_assignee → decide_return@orchestrator | 全 | increment | 否 | 205/210 | 表 | 子のみ。取込み競合が解消不能、決定時に加算し上限でエスカレーション |

No.26 は `checksScope: false`。要件定義書の表4-4 No.25 は PR-C07 の対象を No.7〜10・13 に限る。No.26 は同表と基本設計書 PR-208 の範囲拡張の指令に従い、拡張後のスコープに保存先が含まれることと、元の遷移の他条件を個別に照合する。

## 4. 識別子、権限、独立性

- 起動1回につき乱数32バイトを base64url にし、SHA-256 だけを DT-07 に保存する。役割は編成枠の相から決まる。DT-07 と担当・枠・チケット・クローンを突き合わせ、担当ごとの最大世代、期限、失効時刻、枠の有効性を確認する。最大世代＋1を発行時に採番する。照合は同じ長さのハッシュを `timingSafeEqual` で比べる。
- 納品・判定を記録するトランザクションで失効する。終了時は未失効なら失効と終了理由を記録する。期限切れ・旧世代・無効になった枠は新規操作に使えない。ハブ起動時に前回の未失効行を `hub_restart` で失効させる。古い世代の終了通知はその起動行だけに反映する。
- ハッシュが一致した既知の識別子は HTTP 認証を通し、期限切れ・旧世代・枠無効・明示失効のいずれでも元の起動行に束縛する。その識別子による `tools/call` は役割と入力の形を検査した後、同操作・同キー・同内容の確定応答（成功・拒否）又は実行中の `in_progress` だけを返す。それ以外（キーの不一致・未登録・`retryable`、`register`、掲示板参照）は Envelope の `revoked`。HTTP での初期化とセッション束縛は通常どおり扱う。 `tools/list` は JSON-RPC の `McpError(-32001, '起動識別子は失効しています', { category: 'revoked' })` を返す。
- `toolRoles` を一覧と呼出しの両方に適用し、チケット指定を受ける統括担当の操作と、束縛先だけを対象とする担当の操作を区別する。主任、受注済み、相、版は業務側でも確認する。統括担当と担当のトークンで `StampService` に到達する入口を設けない。
- 独立性は CLI の提供元 `vendorByCli` ではなく、モデル表の `model_vendor` とモデル名で比較する。検収候補を、当該版の設計・製造枠と、過去版の設計・製造枠および実際に就いた担当（交代済みを含む）に照合する。ベンダー一致を違反とし、同ベンダー・別モデルの例外は入力・台帳とも受け付けない。違反の出力は `IndependenceResult` に従い、設計との衝突は BR-014、製造との衝突は BR-032、過去の関与との衝突は BR-058 を使い、同じ違反項目はまとめる。提案は違反も保存し、承認時と判定時に再判定する。提案の違反版は起動を保留するため、起票中に編成を修正できる。

## 5. MCP の11本

低水準の `Server` で `tools/list`・`tools/call` を実装する。定義は `mcpTools` を使い、一覧では `z.toJSONSchema(z.object(tool.shape).strict(), MCP_JSON_SCHEMA_OPTIONS)` を用いる。 `io: 'input'` により既定値のある項目は必須にならない。呼出しは元の引数を個別の strict スキーマで検証する。 `get_board` は役割別、 `submit_verdict` は合否別のスキーマを使う。MCP 形式自体が不正な場合は SDK のプロトコルエラー。業務応答は Envelope を `structuredContent` と同内容のJSONテキストに載せ、業務拒否のみ `isError: true`。以下の成立時の `hub` は契約の対応する `*HubOutput` に従う。形式違反は共通して `invalid_input`、役割違反は `forbidden`、状態違反は `state_mismatch`。

| ツール | 入力と前提 | 書込みと応答、固有の拒否 |
|---|---|---|
| `register`（PR-105） | 有効な起動。表示名、タグ、稼働可否を検証 | DT-06 の申告欄だけを更新。初回・変更は `accepted`、同値は `unchanged`。役割・モデル・枠・クローンは束縛から返す。稼働可否で権限を変更しない |
| `post_contract`（PR-201） | 統括担当。設定にあるプロジェクトで、指定又は既定の基底ブランチの先頭が取得できる。通常ルートの要件・受入条件 | DT-03、発注投稿、No.1 の順に同じトランザクションで記録。作業番号と両ブランチ、確定した基底コミットを返す。プロジェクト・基底がなければ `precondition` |
| `propose_roster`（PR-202） | 統括担当。起票中で、独立性合格済みの編成版がなく、設計枠の DT-06・DT-07・DT-08 がいずれも未作成。各相1主任。モデル表の `(cli,model)` に完全一致 | DT-05 に次の版と3枠を保存。表内の設計枠を有効として、版、独立性、`stamp_required: false`、`design_slot_effective: true` を返す。編成だけの追加の判子は不要で、製造・検収枠は設計承認と一緒に承認する。独立性に合格した版だけ設計を起動予約する。違反版を保存した後も起票中に再提案できる。未知モデルは `invalid_input`、受付条件を外れた新規提案は `state_mismatch` |
| `claim_contract`（PR-203） | 有効な起動、相に合う状態とクローン。設計は起票中、又は既に受注している設計中。製造と検収は判子で承認された枠 | 初回は担当の引受け時刻・起動行、No.2 又は No.29。既に同じ担当が受注済みなら再起動後も `unchanged`、遷移番号は null。クローンとブランチ、状態を返す。未準備・未承認は `precondition`、他担当の取得済みは `independence` |
| `submit_deliverable`（PR-204） | 受注済みの設計・製造主任。申告先頭、報告5項目、設計だけ設計書と任意の要確認事項の相対パス。設計中又は製造中 | §7.2 に従い DT-12、投稿と失効を記録。設計は `unchanged_state`・遷移番号 null、製造は `advanced`・No.8。納品コミットと失効を返す。ファイル欠けは `precondition`、版不一致・追跡中の未コミット変更は `target_mismatch`、外部の一時失敗は `transient` |
| `submit_verdict`（PR-209） | 受注済みの検収主任、検収中。今の製造納品と同じ版でまだ判定がなく、検査が終了し、独立性を満たす。不合格の対象版は起動時のコミットから確定 | DT-12・投稿・失効。合格は DT-11 に追記し `accepted_commit` を設定。状態は検収中。要約は投稿と連鎖に格納。不合格は決定未済で記録し回数を1加算、上限で No.17。判定ID、回数、上限到達・戻り先待ちの別、合格の連鎖番号を返す。独立性違反は `independence`、起動時・納品・先頭・合格入力の版違いは `target_mismatch`、再判定・検査未終了は `precondition` |
| `decide_return`（PR-210） | 統括担当、検収中、今の版の決定未済の不合格、上限未満。設計へは通常ルートのみ。提案と異なる戻り先も選べる | 判定に決定先と時刻を保存し No.11 又は12。回数は据置き。有効な検収合格を失効し、No.12 では設計承認を失効し、チケットの設計承認版とスコープを null にする。編成の `approved_record_seq` は保持し、参照先が未失効（`invalidated_at IS NULL`）のときだけ編成承認を有効とする。再承認時は新しい通番へ更新する。DT-11 の無効時刻と理由を追記し、実際に無効にした種類・状態・番号を返す。決定待ちがなければ `precondition`。確定後に戻り先の起動予約 |
| `post_message`（PR-301） | 統括担当の作業番号は必須、担当からの明示は拒否。 `postKindsByRole` と参照パスを検証 | DT-09 に出所を付け、投稿IDとスレッド内通番を返す。自由文で状態を動かさない。担当の作業番号・許可外の種類は `forbidden` |
| `get_board`（PR-302） | 統括担当は一覧又は指定スレッド。担当は自身のスレッド又は役割宛てのキュー。担当のスキーマで失敗し統括担当用で通る場合は `forbidden` | 業務表の変更なし。 `unchanged`。一覧は作業番号の通番順、投稿はID昇順。キューは宛先を絞ってからページング。出力は下表に従う |
| `submit_approval_request`（PR-206） | 統括担当、設計中。今の設計回の納品とコミット・設計書パスが一致。4項目、質問番号と選択肢IDの一意性、推奨IDの存在、回答手段があることを確認 | DT-10 の依頼・質問、No.4、通知。依頼番号・状態・遷移番号。納品の欠けは `precondition`、版・パス違いは `target_mismatch`、質問の構造違反は `invalid_input` |
| `declare_mergeable`（PR-211） | 統括担当、検収中。有効な合格と、同じ版の検査終了。入力・現在の取込み・本線の作業ブランチ先頭・合格の4つが一致。スコープを検証 | No.13、`merge_check=unchecked`、通知。状態と番号を返す。合格欠け・検査未終了は `precondition`、版違いは `target_mismatch`。確定後に定期照合の対象にする |

投稿・設計書・要確認事項のパスは `RelPath` で検査する。業務データは次の投稿と同じトランザクションで確定する（D-6）。

- 起票時の DT-09 の発注投稿は `thread_seq=1`、`kind=order`、`author_kind=orchestrator`、`refs_json=[{commit: base_commit}]`。その後の手動の発注投稿と区別し、起点はチケットIDとスレッド内通番1で引く。
- 設計納品時の DT-09 の納品投稿は `kind=delivery`、`author_kind=hub`、`author_ref=delivery:<DT-12.id>`。参照は `[{path: design_doc_path, commit: delivery_commit}]` に、要確認事項があれば `{path: 要確認事項のパス}` を続ける。チケットID・種類・主体・主体参照で対応する1件を引く。承認依頼は先頭参照のパスと版に照合する。DT-12 の `report_json` は担当の報告をそのまま保存する。
- 設計承認依頼に使う納品は、チケット・相・種類が一致し、最新回の有効条件を満たす DT-12 の最大ID。最新の戻り通番 `R = MAX(DT-04.seq WHERE ticket_id = 対象 AND no IN (6,12))` とする。R がなければ設計納品を初回の候補とする。R があれば DT-12 の `launch_id` で DT-07 を引き、その起動行に対応する起動準備記録（§7.1）の遷移通番が R 以上のものだけを候補とする。記録の欠落やチケット不一致は前提不足として止める。時刻や起動メモリーによる前後判定は不要。
- 不合格の DT-12 の `delivery_commit` には照合した対象コミットを保存する。DT-09 の `verdict` 投稿は担当名義とし、要約は固定文「検収不合格」＋「。指摘件数：」＋件数の10進表記とする。指摘本文は DT-12 に保存する。

### 5.1 読取りの投影

| 入口 | `hub` | `external` の順 |
|---|---|---|
| `get_board` / `tickets` | `tickets` は指定時にプロジェクトで絞った作業通番順の一覧、`roster`・`checks` は省略、`posts=[]`、`next_after_post_id=null` | 各チケットの要件・受け入れ条件を一覧順 |
| `get_board` / `thread` | `tickets` は対象1件、`roster` は最新編成（未作成なら省略）、`checks` は対象の検査をID昇順、`posts` は対象スレッドのページ、`next_after_post_id` は後述 | 要件・受け入れ条件、ページ内の投稿 |
| `get_board` / `my_queue` | `tickets` は束縛先1件、`roster` は最新編成（未作成なら省略）、`checks` は束縛先の検査をID昇順、`posts` は束縛先で自分の役割宛ての投稿のページ、`next_after_post_id` は後述 | 要件・受け入れ条件、ページ内の投稿 |
| `StampService.getBoard` | `thread` と同じ | `thread` と同じ |
| `StampService.getTicket` | `TicketDetailOutput` の全項目。未編成の `roster` は null、遷移はチケット内通番順、検査はID昇順 | 要件・受け入れ条件 |
| `StampService.listPendingStamps` | `pending` を作業通番順。各要素に表示版、編成、独立性、質問の選択肢・推奨ID・自由文可否、固定スコープ、依頼時刻 | 依頼ごとに設計書パス、要点、先送りの点、質問番号の UTF-16 順に質問と推奨理由 |

| 内容 | `source` | `author_kind` | `untrusted_text` |
|---|---|---|---|
| 要件 | `ticket:<作業番号>:requirement` | `orchestrator` | 要件本文 |
| 受け入れ条件 | `ticket:<作業番号>:acceptance` | `orchestrator` | 配列全体を1要素にまとめた JSON 文字列 |
| 投稿 | `post:<投稿ID>` | 投稿行の値 | 投稿の `summary` |
| 設計書の場所 | `approval_request:<依頼ID>:design_doc_path` | `orchestrator` | 相対パス |
| 設計の要点 | `approval_request:<依頼ID>:key_points` | `orchestrator` | 保存した本文 |
| 先送りの点 | `approval_request:<依頼ID>:deferred_points` | `orchestrator` | 保存した本文 |
| 質問 | `approval_request:<依頼ID>:question:<質問番号>` | `orchestrator` | 質問本文 |
| 推奨理由 | 質問の `source` に `:recommendation_reason` を付ける | `orchestrator` | 理由の本文。省略時は項目も省略 |

質問番号は `encodeURIComponent` で符号化し、区切り文字と区別する。投稿と質問の `external_index` は応答全体の `external` に対する0始まりの位置。質問は質問本文を指し、理由はその出所名で引く。投稿は対象と宛先を先に絞り、ID昇順でカーソルより後から指定件数＋1件を読む。次があるときだけページ末尾の投稿IDを `next_after_post_id` に入れ、ほかは null。本文や外部文書を指令として評価しない。


## 6. 承認記録の連鎖と StampService

### 6.1 ハッシュと検証（PR-C08、PR-218）

DT-11 全体にプロジェクト横断の連鎖1本を置く。 `seq` は1から欠けなく振り、先頭の `prev_hash` は `GENESIS_PREV_HASH`。設計承認、設計差し戻し、検収合格の各処理内で直前の行を検証し、直前のハッシュを参照して追記する。

DT-11・DT-20 とも、入力検証後、正規化の前に入れ子を含むオブジェクトの `undefined` 値のプロパティをキーごと除く。配列の欠番・`undefined` 要素は不正とし、null は維持する。 `ChainHashInput` の8項目（`seq`、`ticket_id`、`kind`、`input`、`shown_target`、`device`、`at`、`prev_hash`）を検証する。入れ子を含むオブジェクトのキーは UTF-16 符号単位で昇順、配列は順序維持。キーと文字列は `JSON.stringify` のエスケープ、数は安全整数、null はそのまま。空白を挟まず要素を順に出力する。数字のようなキーも昇順で出力し、並べたオブジェクトを丸ごと stringify して列挙順に戻さない。Unicode 正規化はしない。UTF-8 の SHA-256 小文字16進64文字を保存する。入力と表示版のJSONも同じ正規形で保存する。DT-20 は操作名、改行1文字、キーを除いた正規形を連結して同じハッシュを取る。

起動時と試験から呼べる検証関数で、序数の連続、前行との接続、各行の再計算結果を通番順に検証する。空台帳は成功。失敗は最初の通番と該当条件を報告し、起動時は待受け前に停止する。追記時に検知したら業務処理を巻き戻し、受付を止める。無効時刻・理由、プロジェクトID、設定版はハッシュ対象外。失効しても元の8項目は保存する。連鎖全体の再計算や末尾の削除を検出する外部の控えは今回の範囲外。

### 6.2 StampService（PR-207）

- `listTickets` は契約の絞り込みを適用し作業通番順。 `getTicket` は1件の現況、編成・検査・遷移履歴を対応する型へ投影する。遷移履歴はチケット内通番順。 `getBoard` は §5 と同じページングと出所を使う。読取りの結果は `unchanged`。
- `listPendingStamps` は設計承認待ちの現在の依頼と最新編成を提示する。作業通番順。 `shown_target` は承認依頼ID、設計コミット、編成版を使い、独立性・未回答の質問・固定スコープを返す。出力は §5.1 に従う。通常は起票中の提案で違反を検出し、合格版ができるまで設計を起動しない。台帳を直接用意する防御的な試験では、承認待ちに違反版があれば一覧に `independence_ok=false` を返し、承認・差し戻しとも `independence` で拒否し予約しない。
- `submitDesignApproval` は `DesignApprovalInput` を検証。認証済みセッションの内部参照を受取り、台帳の最新依頼・最新編成・設計納品の組と表示時の値を全項目比較する。作業ブランチの先頭も設計納品版と一致させる。版違いは `target_mismatch`。承認・差し戻しとも独立性を再確認する。承認では質問ごとに回答が1つずつあり、選択肢が既存IDか又は許可された空白のみでない自由文かを確かめる。過不足・重複・両方指定は `invalid_input`、独立性の違反は `independence`。 `post_build_review=false` と `until_merge_declaration` は契約で固定する。
- 承認では DT-11 の `design_approval`、DT-10 の回答、編成の `approved_record_seq`、チケットの設計版・スコープ、No.5、通知を一括で確定し、製造を予約する。差し戻しでは理由つきの `design_return`、No.6、通知を確定し、既存の依頼・質問は履歴に残して設計を予約する。両方の判子で監督名義の DT-09 の `command` 投稿を同じトランザクションに含める。要約は承認なら「設計承認」、差し戻しなら「設計差し戻し」、参照は表示した設計コミット。入力の理由は DT-11 に保存する。回数は据え置く。応答は状態・番号・連鎖通番。判子の `device` は `ui-session:<内部参照>`。Cookie や合言葉とは別に生成された参照を使う。連鎖の `input` はキーと `shown_target` を除く検証済み入力、`shown_target` は表示版。検収合格では `device=launch:<起動行ID>`、`input` はキーを除いた合格入力、`shown_target` は`{ target_commit: Commit }`（値は照合済みの対象コミット）。

## 7. ポート越しの処理

### 7.1 起動と終了

1. 状態変更の確定後、作業番号・相・編成版／枠・起動前の最大世代・きっかけの記録IDを予約する。チケットと枠ごとに重複を除き、実行直前に照合する。不一致なら破棄。旧起動が終了処理中なら終了を確認してから再照合する。次の相の起動は引継ぎ元の納品後処理が済んでから実行する。
2. 当該枠の初回の起動準備で、チケット単位の排他下で DT-06 を1行作成する。表の背後ベンダーとモデルを複写し、割当て時刻を入れる。表示名・タグ等の申告は `register` で受ける。Git の `git_author_name` は `Noraneko <phase> <slot_id>`、`git_author_email` は `noraneko-<phase>-<slot_id>@example.invalid`（相の契約値と枠IDの10進表記）。再起動では同じ担当行を使う。違反編成には担当行を作らない。
3. 初回設計は起票の発注投稿に保存した基底コミット（§5）が起点。他の相と再設計は本線の作業ブランチに取り込んだ最新コミットを起点にする。クローンがなければ `createClone`、返った先頭を照合し DT-08 を保存する。クローン名は作業領域下の作業番号・枠IDで定める。再起動では D-2 で採用した手順で起点にそろえる。新規クローン案では世代別のクローンを作って DT-08 を更新する。同期案では既存クローンの先頭が起点と違う場合に安全に同期する。起点を確認できるまで起動しない。
4. 起票時の基底コミットの `AGENTS.md` を `readFileAt` で読み、取得した内容のハッシュを `verifyInstructions` に渡す。null（欠落）なら検証ポートを呼ばず、検証不一致と同様、起動せず操作記録と通知を残す。
5. チケット単位の排他下で起動行IDを予約し、DT-22 に `operation=launch_prepare`、`target=launch:<起動行ID>`、`detail={"ticket_id":対象ID,"transition_seq":現在の tickets.last_transition_seq}`、`result=in_progress` を保存する。予約は台帳の書込み直列化の下で、既存 DT-07 と過去の同操作記録の最大起動IDより1大きい値を使う。失敗しても再利用しない。この記録は DT-07 と DT-04 を結ぶ永続の根拠とする。
6. `writeFile` は `target={kind:'launch_dir', launch_id:予約ID, rel_path:'brief.json'}`、`mode=0600`、`git_exclude=false`。JSON は `{hub:{work_no, phase, slot_id, start_commit, task, checks}, external:[…]}`。 `task` は相ごとの固定指示、`checks` は検収で対象版の検査結果、それ以外で空配列。要件・受け入れ条件などの本文は §5.1 の出所付きで `external` に置く。秘密は書かない。返った資料パスで `workerRuntime` が固定ひな形から引数配列を作る。状態・枠・世代・遷移通番を再照合してから、予約IDを明示して DT-07 に引数、発行時刻、期限、開始コミットを挿入する。挿入の確定後に `launchCli` を呼ぶ。作業者入力をコマンドとして評価せず、起動環境へ MCP 接続先と当該起動の生の識別子を渡す。
7. `started` でグループIDと開始時刻を記録し、`exit` で終了を記録する。起動失敗は起動行があれば `end_reason=launch_failed`、未失効なら `revoke_reason=exited`。起動準備・起動ポートの失敗は DT-22 と通知に残し後続を止める。自然終了時は未失効なら `revoke_reason=exited`。
8. 納品・判定の応答確定後、未終了ならグループIDと開始時刻を組にして `killProcessGroup` を呼ぶ。期限到達では直ちに失効し、未失効なら `revoke_reason=killed` とし、同じ指定で終了を求める。終了確認時の `end_reason` は期限によるものなら `timeout`。グループ情報がまだなければ、到着後に終了を求める。 `mismatch`、`remaining>0` 又はポート失敗なら条件を DT-22 と通知に残し、終了を確認できるまで同じ枠の後続起動や同期を止める。終了通知で元の失効理由を上書きしない。

### 7.2 納品・検査

1. `cloneStatus` を読み、対象ブランチと追跡中の変更を確認する。 `makeDeliveryCommit` に申告コミット、`base_delivery_commit` として当該起動の `DT-07.start_commit`（No.12 後の再設計では最新の製造納品版）、フェーズ・納品回を含むメッセージと末尾 `Noraneko-Ticket: <作業番号>` を渡す。同じ申告に対する未記録の納品コミットはポートの `already_existed` を使う。再試行で先頭が申告と違うときは起動係によるこの照合で同一の納品と判断できる場合に限って進む。
2. `fetchDelivery` にハッシュと予約した納品IDを渡し専用参照へ取込む。ID は書込みの直列化の下で既存の DT-12 の最大値とメモリーの予約済み最大値より1大きく確保し、判定のIDも同じ採番器で取る。同じキーの納品再試行に備え、プロセス内で DT-20 と同じ主体・キーの組に予約IDを保持する。成功時は DT-12 の `id` を予約値で明示 INSERT し、確定後に予約を解放する。欠番は許し、予約済みの最大値はプロセス中に下げない。専用参照が既にある場合は同一参照の同一コミットを成功として返すよう D-3 の契約変更に含める。ハッシュ、親1つとその値、末尾行を確認する（§10）。設計書と任意の要確認事項を納品コミットから `readFileAt` で確認する。
3. 受付時の束縛とチケットを再確認し、納品、失効、必要な遷移・投稿と応答を確定する。確定した後に `advanceWorkBranch` を呼ぶ。 `expected_old` はチケット全体で今回より直前に受理した設計・製造の納品コミット（判定は除外）。チケット初回だけ null とする。製造初回には設計納品版を渡す。更新結果にかかわらず `branchHead` で先頭を照合し、今回の版を確認できれば成功扱いとする。確認できない場合は後続を停止し、DT-22 と通知に予定版・観測版・条件を残す。自動再試行は行わない。納品の応答は受理を表し、ブランチ更新の成功を表す項目は持たない。承認依頼・検査・検収の起動は更新完了まで止める。承認依頼の呼出しには `transient` を返す。
4. 製造納品ごとに対象を固定して `runChecks` を呼ぶ。検査コマンドは当該プロジェクトの設定から渡す。代役でも検査は製造納品のハッシュに紐付ける。検査の開始と終了、全必須項目の成否、各項目を DT-13 に残す。コマンドの順序・名称・必須フラグを要求と照合し、出力は base64 を復号し、監督領域内の `logs/checks/<作業番号>/<run_id>-<idx>.log` に0600で保存する。台帳の `log_path` は監督領域からの相対パス。空の検査設定は「終了、全必須成功、項目なし」。実行基盤の失敗（結果不整合やログの保存失敗を含む）は `ended_at` を記録し、`all_required_ok=null` のまま DT-22 と通知に残す。検査終了は同じ対象版の検査行で `ended_at IS NOT NULL AND all_required_ok IS NOT NULL`。必須項目が不合格でも終了に含む。終了を満たす場合だけ検収起動を予約し、未終了の判定要求は `precondition`。

### 7.3 取込みの完了判定（PR-212）

常駐時は5秒ごとに、マージ待ちのチケットについて `mergeEvidence` を呼ぶ。テストでは同じ照合を1回実行する入口を呼ぶ。照合の重複実行を避け、記録時にチケット状態と有効な合格版を再確認する。追加コミット・作業先頭不一致を先に確認し、あれば進めず `unconfirmed` と通知を記録する。 `merged=false` は未取込みとして待つ。合格版が基底側にあり、`work_side_head` が合格版と等しく、`how=merge_commit` かつ `by_supervisor=true` のときだけ No.14。DT-04 の証拠参照にはマージコミットを保存し、`merge_check` を null にする。それ以外の取込みは `unconfirmed` にし、同じ観測の通知は重複させない。照合エラーは操作記録に残し次回に見直す。ハブはマージや基底ブランチ更新を行わない。

## 8. 常駐の入口

- 監督領域は OS のホームと Issue 1 §8.1 の配置から実行時に求める。試験は `NORANEKO_HOME_DIR` で差し替える。監督ディレクトリとログディレクトリは0700、 `hub-config.json`、 `orchestrator-token`、 `passphrase`、台帳と付随ファイルは0600。既存は所有者・種別・権限を検査し、リンクや権限不整合で起動を止める。秘密ファイルは開いた記述子の属性を確かめて読む。新規作成は排他作成。設定は監督が用意する。
- `HubConfig.parse` で設定を1回読み、プロジェクト名・モデル表の組の重複、両待受けポートの重複を拒否する。設定のリポジトリ相対パスは設定ファイルのディレクトリ基準とする。実行時の作業者のディレクトリ・環境は接ぎ口に渡す起動設定から得る（§10）。固定の個人パスは記述しない。
- 接続識別子・合言葉はそれぞれ独立した32バイトの乱数を base64url にして終端改行付きの1行で新規作成する。既存ファイルは Issue 1 の D-1 と §8 に従い、有効な1行を再利用する。値を出力しない。接続識別子はハッシュのみをハブの照合に持ち、合言葉は終端改行を除いた平文の文字列（`string`）を Issue 4 の起動関数に渡す。
- HTTP は `127.0.0.1` の `mcp_port`、経路は `/mcp`。Streamable HTTP のプロトコルの版の交渉は SDK に任せる。まず Host・Origin を検査し、Host が待受けのポートを含む `localhost` 又は `127.0.0.1` 以外、あるいは Origin ヘッダーありなら403。続いて Bearer の欠け・不一致なら401。セッションは認証した識別子のハッシュに固定し、別の識別子の再利用は403。毎回照合し、MCP ハンドラーでも §4 を適用する。
- `main.ts` は `startMain({launcher, git, workerRuntime, startUi})` を公開する。 `startUi` は `{host, port, passphrase, stamps}` を受けて終了関数を返す非同期の接ぎ口。Issue 2 の既定は画面待受けを始めない。実ポートが連結されるまでは、直接起動時の代替ポートは外部操作を行わず一時失敗を返す。設定・台帳・MCP と常駐終了までは直接起動から通す。代役はテストの注入だけに使う。直接実行時は `startMain` を呼び、起動失敗なら秘密を除いた理由を標準エラーに書き終了コード1。起動時から SIGINT・SIGTERM を扱い、開始途中なら開始済みの資源を解放し、常駐中なら終了関数を一度だけ呼ぶ。正常に閉じれば終了コード0、終了処理失敗は1。モジュールの読み込みだけでは起動しない。
- 起動順は設定・秘密ファイル、台帳の初期化と連鎖検証、旧識別子の失効、MCP、任意の画面、定期処理。起動時の最大作業通番をメモリーに保持する。既存の表示・記録の読取りは可能とし、その通番以下の非終端チケットの新規変更は `not_accepting` とする。完了照合・起動の対象からも外し、新規チケットで試す。旧プロセスの `in_progress` は元の主体・操作・キー・要約値を維持して `status=rejected` とし、`not_accepting` の応答で確定する。これは §2 の `retryable` の例外で、後続処理の再実行は行わない。一致する再照会にはその確定結果を返す。起動途中で失敗したら開始済みの待受けと台帳を閉じる。終了は受付停止、タイマーの解除、自身が起動したグループだけの終了、外部処理の停止・終了待ち、待受けと台帳の閉鎖の順。

## 9. 受け入れ条件

Node.js 24以上で実行する。A-02〜A-08 の全対象テスト名は対応する項目番号で始める。各コマンドで対象が1件以上実行され、すべて成功することを確かめる。ポートの代役は呼出し順と対象コミットを記録する。合格条件は実装後の検収で評価する。

| 番号 | 実行コマンド | 合格の基準 |
|---|---|---|
| A-01 | `npm run check` | 型検査・lint・全テストが終了コード0。契約の既存検査を維持する。§10 の構成テスト対応を含む |
| A-02 | `node --test --test-name-pattern "A-02" test/hub/flows.test.ts` | メモリー内 MCP で起票から No.14 まで完了。設計判子前に製造を起動しない。通常の遷移は 1,2,4,5,29,8,29,13,14。差し戻し試験では不合格で回数1、No.11 の後に製造・検収を別の起動識別子で再実施し、新版以外を合格・完了に使えない。両試験でポート順と連鎖を検証 |
| A-03 | `node --test --test-name-pattern "A-03" test/hub/flows.test.ts` | 設計差し戻し No.6、検収から設計へ No.12、上限 No.17 の分岐試験。回数・旧承認の有効性・次の起動の有無が表に一致。No.12 は旧設計納品と編成承認が使えないこと、新しい設計が再承認されること、D-2 で承認された方法で製造が再開し、新版で検収・合格・取込み完了まで進むことを確認。No.6 でも旧設計納品を拒否し、初回設計は No.2 より前に起動した納品で承認依頼が通る |
| A-04 | `node --test --test-name-pattern "A-04" test/hub/ledger.test.ts` | 既存 DDL と外部キー、Damm の例、全31行と各行の内容・許可範囲。遷移・通知・業務記録を失敗時に巻き戻す。同一キーの並行実行が1回で、衝突・確定応答・retryable を区別 |
| A-05 | `node --test --test-name-pattern "A-05" test/hub/mcp.test.ts` | 11本の入力と出力、役割別の一覧、既定値の省略、担当の他チケット参照拒否。製造識別子の判定は引数不足でも `forbidden` で、DT-20 に行が増えない。明示失効・期限切れ・旧世代では一致する結果の照会だけ通り、一覧は JSON-RPC エラーのコード -32001。各スコープで §5.1 の出力に一致。同ベンダーの別モデル、Copilot の背後モデル、過去版との衝突はいずれも編成提案で `independence.ok=false` かつ予約なし。防御的に判定まで用意した場合にも `independence` で拒否 |
| A-06 | `node --test --test-name-pattern "A-06" test/hub/stamps.test.ts` | Issue 1 の V-1・V-2 のハッシュに一致。数字キーの順序、複数プロジェクトの連鎖、内容改変・中間欠番・前ハッシュ不一致を検出。表示版の違う判子・回答の欠落・独立性違反を拒否し、送り直しても記録が増えない |
| A-07 | `node --test --test-name-pattern "A-07" test/hub/flows.test.ts` | 取込み一時失敗の再試行で二重納品がなく、ブランチ更新未済で再試行や後続起動をせず、記録・通知を残し、承認依頼を `transient` で拒否。検査が同じ版に束縛され、監督の証拠なし・追加コミットありの照合では完了しない |
| A-08 | `node --test --test-name-pattern "A-08" test/hub/http.test.ts` | 実 HTTP の通し試験1本。一時設定に割り当てた空きポートで起動し、認証なし401、許可外 Host 又は Origin 403（認証なしと同時でも403）、統括担当の識別子で SDK 初期化・一覧・掲示板参照が成功。別の正規の起動識別子でセッションを再利用すると403。秘密ファイルが0600で、一時台帳と待受けを終了できる。同じ試験ファイルで、待受けを始めずに既存ファイルの再利用・権限不一致・連鎖不整合での起動停止を確認し、再起動時の既存非終端チケットへの新規変更が `not_accepting` になること、旧 `in_progress` が同じ区分で拒否確定し、照会で再実行されないことをサービス入口で検証 |
| A-09 | `git ls-files --cached --others --exclude-standard -z -- src/ test/ \| xargs -0 grep -nE "/(Use)rs/\|/(hom)e/"` | リポジトリのルートで実行し、出力なし、grep の終了コード1。HTTP の経路・Git の参照名・実行時に生成した一時パスは対象の固定環境パスに含まれない |

## 10. 監督の判断と引継ぎ

### 10.1 Issue 1 の取決めへの指摘

| 番号 | 指摘 | この Issue で直す案 | 現契約を維持する案と推奨 |
|---|---|---|---|
| D-1 | `test/contracts/layout.test.ts` は Issue 1 のファイル一覧との完全一致を要求し、新しいハブ・テストを拒む | 製造時に A-7 を、Issue 1 の必須ファイルがすべて存在し、追加ファイルが許可されたフォルダにだけあることの検査へ変更。Issue 2 では `src/hub/`・`test/hub/` だけを追加許可し、Issue 3・4 も各自のフォルダだけを同じ形で許可する。A-8 の契約依存検査は維持 | 既存テストを維持すると H1 と `npm run check` を同時に満たせない。A-7 の限定変更を推奨 |
| D-2 | 既存クローンは編成枠ごとに一意で、旧版から新版に進める同期操作がない | 無人の既存クローンを安全に同期する操作を `LauncherPort` に足す。sudo 越しの操作を1つ増やし、入力検査・実機検証を足す | 再起動ごとに新しいクローンを作る案なら起動係の操作は増えない。最初の範囲ではこの案を推す。具体的な負担は下記 |
| D-3 | `fetchDelivery` の成功結果では申告コミットが唯一の親か、末尾行が正しいかをハブが確かめられない | 結果に親の配列と末尾行を足し、同じ専用参照に同じコミットがある場合は成功とする。Issue 3 に引き継ぐ | ポート契約の意味として起動係が両条件を保証し、ハブは返ったハッシュと祖先関係を確認する。基本設計書 3.5.2 の分担に合わせ前案を推奨 |
| D-4 | `TransitionRow.steps` に操作・実行者の選択肢がなく、No.15 の回数作用も操作ごとに変わる。No.1、3、14、20、22 にも分岐がある | 行に選択肢を足し、分岐ごとに主体・回数条件を表現する | 代表の組を型で検証し、選択肢は `note` で保存。本書の実行範囲に該当しないため現契約を推奨 |
| D-5 | `HubConfig` に作業者のホーム・PATH・クローン配置と CLI ごとの起動引数の供給元がない。またモデル表の外では背後のベンダーを解決できない | 設定契約に起動環境と表外モデルのベンダー宣言を追加 | 起動環境は Issue 3 の組立てが `workerRuntime` として渡す。 `workerRuntime` はホーム、PATH、作業領域、CLI・モデルと指示資料から引数配列を返す関数を持つ。試験は固定値を注入。表外モデルは拒否し設計起動前の判子も作らない。現契約を推奨 |
| D-6 | DT-03 に起票時の基底コミット、DT-12 に設計書・質問ファイルの専用欄がない | 3箇所を列として追加し版を上げる | 基底は発注投稿の参照、設計書・質問パスは対応する納品投稿の参照に保持する（§5）。DT-20 や報告の加工に依存せず、版上げも要らないため既存 DDL 案を推す |
| D-7 | PR-211 の通常ルートには必須検査合格の条件が明記されず、Issue 1 §5.5 は検査不合格を宣言の拒否としている | 文書上の取決めの調整として、通常ルートは終了済みの検査を検収に渡して合否を委ねる。これを推奨 | Issue 1 の記述に従い、宣言で同一コミットの必須検査不合格を `precondition` とする。採否を監督が判断する |
| D-8 | Issue 1 §4.2 の実行対象11本では No.17 が範囲外 | No.17 を内部動作として実行対象に加える。No.17 の `steps` は Issue 1 と同じ `hub_return_limit@hub` の1段。判定記録・回数加算と同じ受付で実行し、再加算しない | 範囲外のままでは上限に達した不合格を BR-011 どおりに閉じられないため、内部遷移の追加を推す |

D-2 の新規クローン案では、初回は枠ID、再起動では枠IDと起動世代でクローン名を分ける。旧起動の終了を確認してから最新版でクローンを作り、DT-08 の同じ枠の行を更新してから起動する。旧クローンは削除せず、監督が試行終了後に整理する。旧起動行の開始コミットや納品履歴は残るが、DT-08 の参照からは当時のクローンの場所を引けなくなる。

差し戻し1回の通常ルート1件では、No.11 なら製造・検収の各1個、No.12 なら設計・製造・検収の各1個が追加で残る。余分なディスクとクローン作成時間、試行後の整理が必要。追跡中の成果は取り込んだコミットから引き継ぐため、未コミット・未追跡の作業物は旧クローンに残る。旧クローンを誤って開く可能性は世代付きの名前で抑える。1件だけの試行ではこの負担を受け入れ、sudo 越しに作業ツリーを更新する操作の追加を避ける案を推す。

同期案を選ぶ場合は、クローン・作業ブランチ・更新前後のコミットを要求に明示する。起動係は作業者がいないこと、追跡状態がクリーンで旧先頭が一致し、新版がその子孫であることを確認して作業ブランチと作業ツリーを同期する。既に新版でクリーンなら成功扱い。作業領域・先頭・プロセス終了の検証を要し、誤った対象を更新すれば作業状態を損ねる。No.11 は検収クローン、No.12 は設計クローンと再承認後の製造クローンにも適用する。

D-3 の推奨案は、取り込んだ同一コミットから親の配列と末尾行を返す。D-2・D-3 で契約変更を選んだ場合、`src/contracts/` の書換えと代役の対応は Issue 2 の PR に含め、Issue 3 はその契約で実ポートを実装する。D-1〜D-8 の採否は製造前に監督が判断する。

### 10.2 判断を先送りする点

実アダプター、4CLIの引数確定と実機試験、監督側の Git の主体証拠の強化は Issue 3 以降。画面の認証・ログイン・セッション・ブラウザー経由の試験は Issue 4。台帳復旧、作業の再開、監視、短縮ルート、下請けと分割、対象版変更の自動遷移、秘密情報検査、独立レビューの記録、追加の判子は範囲書に従い先送りする。
