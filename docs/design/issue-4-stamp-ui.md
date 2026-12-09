# Issue 4 設計書　判子の画面

## 0. 位置づけとヒアリング

[最初に作る範囲](first-build-scope-0.1.md)の判子の画面を、監督がハブ機で使う1ページとして作る。チケットの一覧と状態、判子待ち、設計承認、チケットごとの掲示板を提供する。入出力の正は [Issue 1 の設計書](issue-1-contracts-scaffold.md)の指定節と `src/contracts/` の zod スキーマとする。本書の取決めは監督の承認後も【設計案】として扱う。

| 番号 | 監督の決定 |
|---|---|
| H1 | 合言葉ファイルの作成・権限確認・読込みは Issue 2 が担当する。画面は値を引数で受けて照合する。 |
| H2 | Issue 4 は偽物の StampService で検証する。実台帳による状態遷移と連鎖の追記・検証は Issue 5 の結合で確認する。 |
| H3 | 見た目の監修は不要。外部ライブラリを足さず、素の HTML・CSS・JS の1ページを `node:http` で配る。検収担当が画面写しを1枚撮り、監督に見せる。 |

[基本設計書](noraneko-basic-design-0.1.md) 4.4、4.7、6.3、PR-207、PR-601 から、Issue 1 の読替えに従い、待受けは IPv4 ループバック、認証は合言葉と Cookie、更新は5秒間隔の取得とする。5画面のうち今回の閲覧・判子を1ページにまとめる。設計承認は編成表の版も承認し、スコープは「マージ可能宣言まで」、製造後の監修は「なし」に固定する。設計承認・差し戻しの遷移、前提判定、承認記録、掲示板への指令、製造担当の起動予約は StampService の責務である。

## 1. ファイルの分担

| 相対パス | 内容 |
|---|---|
| `src/ui/index.ts` | 起動・停止、HTTP の受付、API の振分け |
| `src/ui/session.ts` | 合言葉照合、Cookie とセッション |
| `src/ui/page.ts` | HTML・CSS・ブラウザー用 JS を含む静的なページ |
| `test/ui/fake-stamp-service.ts` | 固定データと呼出し記録を持つ偽物 |
| `test/ui/http.test.ts` | 実際の HTTP 待受けを使う検査 |
| `test/ui/preview.ts` | 偽物を使ったブラウザー検収用の起動入口 |
| `test/contracts/layout.test.ts`（Issue 1 のファイル。最小の変更） | A-7 のファイル一覧の完全一致を、「Issue 1 のファイルが在ること」と「追加先が許されたフォルダであること」の確認に変え、`src/ui/` と `test/ui/` の下の追加を許す。Issue 2・3 も同じ形にそろえる（首席統括担当の調整） |

製造で扱うファイルは上表に限る。`package.json`、ロックファイル、共有設定、`src/contracts/`、`src/hub/` は変更しない。Issue 2 は `src/hub/main.ts` から入口を呼び、実 StampService と、末尾の改行を除いた1行の合言葉を渡す。

## 2. ハブからの入口

`src/ui/index.ts` から次を公開する。`StampService` は `../contracts/ports.ts` の型を使う。

```ts
export interface StampUiOptions {
  port: number;
  passphrase: string;
  stampService: StampService;
  now?: () => number;
  randomBytes?: (size: number) => Uint8Array;
}

export interface StampUiHandle {
  readonly host: string;
  readonly port: number;
  readonly origin: string;
  close(): Promise<void>;
}

export function startStampUi(options: StampUiOptions): Promise<StampUiHandle>;
```

- `port` は整数の 0〜65535。Issue 2 は設定の `ui_port` を渡す。0 は OS に割り当てさせる試験用指定。待受けは `127.0.0.1` 固定で、開始完了後に `server.address()` から得た待受けアドレスを `host` に入れ、実ポートと `http://127.0.0.1:<実ポート>` を返す。
- 不正なポートや、`LoginInput` に合わないか `\r`・`\n` を含む合言葉は `TypeError` で Promise を拒否する。待受け失敗は Node.js のエラー（例 `EADDRINUSE`）で拒否し、ハンドルは返さない。エラー文に合言葉を含めない。
- `now` の既定は `Date.now`（Unix 時刻のミリ秒）。`randomBytes` の既定は `node:crypto` の同名関数で、呼出しごとに指定バイト数を返す。試験では時計と乱数を差し替えられる。失敗時の1秒待ちは実時間とする。
- ハブは停止時に `await handle.close()` を呼んでから StampService の資源を閉じる。停止は新規受付を止め、処理中の要求を終えてからセッションを消す。繰返しの呼出しは同じ停止結果を返す。待受けの終了に失敗した場合は Promise を拒否する。

## 3. HTTP の受付と応答

判定は次の順とする。失敗した段階で応答し、StampService へ渡さない。

1. **Host**。実ポート付きの `127.0.0.1:<port>` と `localhost:<port>` のみ。`node:http` は Host が欠落した要求をハンドラーに届く前に 400 で拒否することがある。ハンドラーに届いた要求の欠落・重複・不一致は 403。Host と Origin の重複は `req.rawHeaders` で検査する。
2. **経路とメソッド**。未知の経路は 404、既知の経路の未対応メソッドは 405 とし、`Allow` に対応メソッドを返す。
3. **Origin**。GET 以外は、受理した Host に対応する `http://<Host>` が1つ必要。GET は省略可で、あれば同じ照合を行う。必須時の欠落、重複、不一致、`null` は 403。転送用ヘッダーは照合に使わない。
4. **Cookie**。保護 API は有効な `nrk_session` が必要。欠落・不正・期限切れは 401。ページは有効な Cookie がなければログイン用表示を返す。ログインは Cookie 不要。
5. **入力**。POST は `application/json` のみ（UTF-8 の charset 指定は可）。それ以外は 415。本文は実バイト数で 64 KiB まで。宣言値または受信量が超えれば 413 とし、残りを処理せず応答後に接続を閉じる。UTF-8 と JSON を読み、経路のスキーマで `parse` する。GET はパスの作業番号を復号して `WorkNo` で検査し、クエリを対応するスキーマで `parse` する。数値クエリは十進数字列を数値へ変換してから検査する。不正な本文・作業番号・クエリ（未知・重複を含む）は 400。
6. **処理**。ログインとログアウトは画面側で完結し、成功時は 200 と `{ outcome: "accepted", hub: {}, external: [] }` を返す。他の API は次表のメソッドを呼ぶ。拒否を含むサービスの Envelope は内容を保って返し、例外や Promise の拒否には内部の詳細を含まない 503 を返す。

| 経路 | 入力スキーマ・呼出し |
|---|---|
| `GET /` | HTML。Cookie の有効性で初期表示を選ぶ |
| `POST /api/login` | `LoginInput` → `LoginOutput` |
| `POST /api/logout` | `LogoutInput` → `LogoutOutput` |
| `GET /api/tickets` | `TicketListQuery` → `listTickets(query)` |
| `GET /api/tickets/:work_no` | `WorkNo` → `getTicket(workNo)` |
| `GET /api/stamps/pending` | クエリなし → `listPendingStamps()` |
| `POST /api/stamps/design-approval` | `DesignApprovalInput` → `submitDesignApproval(input, { session_ref })` |
| `GET /api/tickets/:work_no/board` | `WorkNo` と `BoardQuery` → `getBoard(workNo, query)` |

API は `application/json; charset=utf-8`。ページと API に `Cache-Control: no-store` を付ける。成立・変化なしは 200（`hub` と `external`）、処理中は 202（`external`）、拒否は `{ outcome: 'rejected', rejection: { category, condition, message }, external: [] }` が画面側生成時の形。サービスの拒否に含まれる `current_state`、`current_target` なども維持する。画面側の `condition` は失敗箇所を表す固定値、`message` は日本語の説明とする。

| HTTP | 拒否区分・条件 |
|---|---|
| 400 | `invalid_input` |
| 401 | `unauthenticated`、`pin_mismatch`（今回の照合処理は前者を使用） |
| 403 | `forbidden`（Host・Origin を含む）、`revoked` |
| 409 | `idempotency_conflict`、`state_mismatch`、`target_mismatch`、`precondition`、`independence`、`secret_detected` |
| 429 | `limit` |
| 503 | `not_accepting`、`transient`（サービス例外を含む） |
| 404、405、413、415 | HTTP の受付段階で決め、Envelope の区分は `invalid_input` |

区分から状態への変換には `rejectCategoryHttpStatus` を使う。最終行は HTTP の条件による上書きとする。

## 4. ログインとセッション

- 起動時に受け取った合言葉を UTF-8 の SHA-256 にし、ログイン入力にも同じ処理を施し、固定長の値を `timingSafeEqual` で比較する。値は前後の空白を加工せずに照合する。照合不一致は1秒待ってから 401 を返す。入力形式による拒否は第3節に従う。
- 成功時は32バイトの乱数をパディングなしの base64url にし、`Set-Cookie: nrk_session=<値>; HttpOnly; SameSite=Strict; Path=/` を返す。平文 HTTP なので `Secure` は付けず、`Domain` と永続化属性は省く。既存の有効な Cookie が付いた再ログインでは、発行に成功した時点で旧セッションを削除する。
- メモリーに保持するセッション情報は Cookie 値の SHA-256（小文字16進）と期限のみ。同名 Cookie の重複や形式不正は無効。有効期限は最後の照合成功から12時間で、期限と同時刻から無効。`GET /` を含め、Cookie の照合が成功したすべての要求で期限を延長する。照合時は固定長バイト列で全件を `timingSafeEqual` し、一致で比較を打ち切らない。期限切れは照合・発行時に捨てる。判子に渡す `session_ref` は一致したハッシュの先頭16文字。
- ログアウトは有効なセッションと空の JSON オブジェクトを確認し、該当セッションを削除して同じ名前・属性に `Max-Age=0` を付けた Cookie を返す。ハブ停止・再起動でも全セッションが消える。合言葉と Cookie の値はログ、応答本文、操作記録に出さない。

## 5. 画面と判子の操作

ログイン画面は合言葉の入力欄、ログインボタン、エラー表示を持つ。ログイン後はチケットの作業番号・プロジェクト・状態、選択したチケットの詳細と掲示板、判子待ち一覧、ログアウトを表示する。判子待ちは依頼時刻の古い順、掲示板は選択チケットの直近の取得分を新しい順に並べる。投稿は種類、投稿者種別、宛先、時刻、本文を表示し、指令は種類で見分けられるようにする。ログイン直後と以後5秒ごとに一覧と選択中の内容を取得する。取得を重ねず、選択変更前の応答は捨てる。401 では本画面のデータを消してログインへ戻す。

1. 判子待ちから項目を開き、作業番号と `shown_target` の3項目、編成と独立性、要確認事項を表示する。要確認事項の文と投稿本文は、それぞれの `external_index` で同じ応答の `external` を参照する。参照が無効なら本文を取得できない旨を表示する。判子待ちの残りの説明は応答の共通欄に出す（第8節）。
2. 承認では各問いについて選択肢または許可された自由記述を入力し、全件の回答を求める。問いがなければ `answers: []`。差し戻しは理由欄を使う。承認と差し戻しを別の操作として示し、確認表示に作業番号・対象版と遷移先（製造中または設計中）を出す。
3. 確認後に1操作につき `crypto.randomUUID()` で冪等キーを作る。表示した `shown_target` をそのまま使い、承認は `post_build_review: false` と `approval_scope: 'until_merge_declaration'` を送る。送信中は再押下を防ぐ。通信切断、202、`retryableWithSameKey` の区分では、監督による再送に同じキーと同じ本文を使う。入力し直して確認した別の操作には新しいキーを使う。本文とキーはページ内のメモリーに持つ。
4. 200 なら結果と承認記録の番号を表示し、一覧・詳細・掲示板を取り直す。`target_mismatch` なら対象版が変わったことを表示し、下書きと再送用の本文・キーを破棄して取り直す。新しい版を見て入力・確認をやり直す。定期取得でも表示中の3項目が変わった場合や依頼が一覧から消えた場合は古い入力での新規送信を止める。結果不明の操作の再送は、元の本文で結果を確認するために残す。それ以外の拒否は区分と説明を表示する。

動的な文字列は `textContent` で表示する。外部データには出所を添え、HTML、Markdown、リンクとして展開しない。設計書の場所は文字で示す。

## 6. 試験方針

`node:test` の各試験は偽物と独立したセッションを用意し、ポート 0 の実待受けに HTTP 要求を送り、終了時に `close()` する。Host を指定する検査には `node:http` のクライアントを使う。偽物は呼出し回数と引数を記録し、承認成立時に試験用チケットを `building` に更新して判子待ちから外し、受付済みの記録番号を返す。連鎖は Issue 5 で本物を確認する。プレビューも同じ偽物を使い、要確認事項、設計承認待ちの1件、掲示板の投稿を用意する。`test/ui/preview.ts` は SIGINT・SIGTERM を受けると `close()` を呼び、完了後に終了する。

## 7. 受け入れ条件

製造後、次を個別に実行して合格・不合格・未検証を記録する。HTTP テストの名前には表の番号を付ける。

| 番号 | コマンド・操作 | 期待結果 |
|---|---|---|
| 1 | `npm run check` | 型検査・lint・テストがすべて成功する。 |
| 2 | `node --test --test-name-pattern=AC-02 test/ui/http.test.ts` | 正しい Host・Origin、Cookie なしの判子 POST は 401。区分は `unauthenticated`、偽物の呼出しは0回。 |
| 3 | `node --test --test-name-pattern=AC-03 test/ui/http.test.ts` | 許可外 Origin と Origin 欠落の POST は 403。偽物の呼出しは0回。 |
| 4 | `node --test --test-name-pattern=AC-04 test/ui/http.test.ts` | Host 違いは 403。接続は実ポートで成功し、ハンドルの `host` は `127.0.0.1`。 |
| 5 | `node --test --test-name-pattern=AC-05 test/ui/http.test.ts` | 誤った合言葉は1秒待って401。正しい合言葉は200と規定の Cookie 属性。ログイン・ログアウトの成功応答は第3節の形。ログイン中の `GET /` で延長し、最後の使用から12時間で失効する。ログアウトおよび再起動の後は旧 Cookie が401となる。 |
| 6 | `node --test --test-name-pattern=AC-06 test/ui/http.test.ts` | Cookie 付きの POST で型違いは415、64 KiB を超える本文は413（分割送信も確認）、不正 JSON とスキーマ違いは400。クエリと作業番号の不正も400。偽物の呼出しは0回。 |
| 7 | `node --test --test-name-pattern=AC-07 test/ui/http.test.ts` | ログイン後の承認 POST は200。偽物が受けた `DesignApprovalInput` が送信値と一致し、`session_ref` が Cookie 値の SHA-256 の先頭16文字と一致する。応答は `building`、遷移5、偽物の記録番号を含み、再取得した一覧は製造中になる。別の試験データで差し戻しは `designing`、遷移6となる。正常なクエリでは、文字列の `project` が `listTickets` に、数値に変換された `after_post_id` と `limit` が `getBoard` に渡る。 |
| 8 | `node --test --test-name-pattern=AC-08 test/ui/http.test.ts` | 偽の `target_mismatch` は409で今の対象版を保持する。ほかの拒否区分も第3節のコードに一致し、例外は503の Envelope になる。 |
| 9 | `node test/ui/preview.ts` を実行し、表示された URL をブラウザーで開く。プレビューの固定合言葉 `noraneko-preview` でログインし、待ち項目と掲示板のあるチケットを選択する。 | ログイン画面から本画面に進み、一覧・判子待ち・掲示板が見える。HTML タグ風の試験投稿は文字で見える。検収担当はここで画面写しを1枚撮って監督への検収報告に添付する。その後、問いに回答して承認し、製造中への表示更新と判子待ちからの消失を確かめ、起動したプレビューを Ctrl-C で止める。 |
| 10 | `git diff --check` と `rg -n -e '/Users/' -e '/home/' -e '/private/' -e 'file://' src test` | 差分検査が成功し、検索は該当なし（終了値1）。`src/` と `test/` の追加・変更差分も確認し、固定の絶対ファイルシステムパスとホームディレクトリ名がない。HTTP の経路はこの条件の対象外。 |

## 8. 取決めへの指摘

- Issue 1 の7.3の判定順の説明には Host・Origin・Cookie をまとめて `unauthenticated` とする記載がある。7.1 と監督の検収条件に従い Host・Origin は403、認証は401とする。Host と Origin の候補がそれぞれ許可されていても、基本設計書6.3の出所確認に沿って要求内で同じホストを求める。
- 判子待ちの説明（設計書の場所、要点、先送り事項）を依頼ごとに結び付ける項目がない。問いの本文として参照されていない `external` は、依頼へ推測で割り当てず、判子待ち応答の共通欄に出所付きで出す。個別表示には対応付けの取決めが要る。
- 基本設計書 PR-207 には差し戻し時の入力済み回答の記録があるが、現行の差し戻し入力には理由だけがある。今回の画面は理由のみを送る。また、設計書の指定コミットの本文を取得する経路がないため、設計書の場所と対象コミットを表示する。

## 9. 先送りと監督の判断

実台帳での承認、連鎖の追記と整合性は Issue 5 で検証する。端末登録、PIN、画面内での設計書の展開、更新通知は後続の範囲とする。第8節の取決めを広げる判断は、個別表示や差し戻し回答の記録が必要になった時点に送る。

追加で監督に決めてほしい点はない。現行スキーマで上記の表示と操作を作る案とする。
