# Issue 15 設計書　M1-1 本線の写し

状態：監督の設計承認済み（2026-12-10。監督の言葉：「推奨案で設計承認します。事前に指定した通り製造を開始してください。」）。首席統括担当の読み：判断1〜4は推す案、BR-047 は案A。要件定義書と基本設計書の書換えは、監督の指示を待つ

追補：PR #19 のマージ後の直しを 11章に足した（【設計案】。監督の設計承認を受けていない）。2.1、2.4、3.2、3.5、6.3 の該当の記述も、11章に合わせて直した

| 版 | 日付 | 内容 |
|---|---|---|
| 0.1 | 2026-12-10 | 初版。監督の決定 Q1〜Q6（2026-12-10）を反映 |
| 0.2 | 2026-12-10 | 設計書の独立レビュー（Gemini Neon）の指摘のうち、統括担当が真と判断したものを反映（末尾「レビューの反映」） |
| 0.3 | 2026-12-10 | 11章「マージ後の直し（追補）」を足した（設計案） |

---

## 0. 位置づけとヒアリング

### 0.1 背景

段階1では、試験用の本線（`/opt/noraneko-test-repo`）を受注者が読める場所に置き、起動係はその本線から作業クローンと検査用クローンを作った（基本設計書 2.5 の版0.2 の注記、表D11-2 の Z-17）。本番のリポジトリは監督の領域にあり、受注者に読ませたくない。基本設計書 DD-51（【設計案】）は、ハブに登録するのは監督のリポジトリとし、受注者が読める場所にはハブが保つ写しを置く案である。この Issue で、DD-51 を作る。

この設計書では、次の2語を分けて使う。

- **監督のリポジトリ**：ハブの設定 `projects[].repo_path` に登録する、監督が所有するリポジトリ。受注者からは読めない。納品の取込み・作業ブランチの前進・マージの確認は、今と同じくここで行う。
- **写し**：作業の根の下の `mirrors/<名前>.git`。ハブ（監督のユーザー）が保つ bare リポジトリ。受注者は読めるが書けない。

### 0.2 監督の決定（2026-12-10）

原文の選択肢をそのまま記す。

| 問 | 原文 | この設計での扱い |
|---|---|---|
| Q1 置き場所 | 「作業の根の下 mirrors/」（作業の根の下に mirrors/<プロジェクト>.git。mirrors/ は監督所有0755、受注者は読めるが書けない。作業の根は管理者所有なので用意は手順書で監督に渡す。起動係の許可の一覧 repositories を写しへ置き換える案） | 2.1、3.3、6章 |
| Q2 形 | 「bare・完了時に消す」（bare。ハブは基点と作業ブランチだけ push。チケット完了時にそのブランチを写しから消す） | 2.2〜2.5 |
| Q3 検査用クローンの元 | 「写しから作る」（ハブが納品で取り込んだコミットも検査用の参照として写しへ送る） | 2.3、3.5 |
| Q4 既存の試験用本線 | 「登録し直して使う」（監督のリポジトリとして登録し直し、受注者から読めない権限に変える手順を、1行ずつ実行できる zsh/bash 両対応のコマンドで手順書に入れる。手で値を置き換える箇所を作らない） | 6章 |
| Q5 要件定義書の改訂 | 「受け入れ条件も合わせて直す」（用語「本線リポジトリ」、BR-044、BR-047、REQ-011、付録A の Q-42 に加え、Q-42 に関わる受け入れ条件の改訂文面の案を、設計書の中に「現行→改訂案」の一覧で示す。要件定義書そのものは書き換えない） | 7章 |
| Q6 権限の確認 | 「起動係の操作を足す」（受注者のユーザーで、写しが読めること・写しに書けないこと・監督のリポジトリが読めないことを確かめる操作。登録のときと担当の起動のたびに呼ぶ） | 3.4、4.4 |

Q2 の「push」は、送る向き（監督のリポジトリ → 写し）を指すものと読み、実際の Git 操作は、写しの側から監督のリポジトリを指定して取り込む形（2.3）にする。理由は 2.3 に書く。読み方が違えば、監督に正してもらう（9章 判断1）。

### 0.3 範囲

範囲に入れるもの：

1. ハブが写しを用意し、点検する処理（登録＝ハブの起動のとき）。
2. ハブが写しへ作業ブランチと検査用の参照を送る処理、消す処理、起動のときの照合。
3. 起動係の `create-clone`・`run-checks` のクローン元を、写しに変えること。
4. 起動係の新しい操作 `verify-access`（Q6）。
5. 取決め（`src/contracts/`）、起動係の設定、ハブの設定の変更。
6. 手順書（起動係の設置手順の改訂、既存の試験用本線の登録し直し）。
7. 確認スクリプト `verify-launcher.ts` の追従と、写しの項目の追加。
8. 要件定義書の改訂案の一覧（文面の案だけ）と、基本設計書の直す箇所の一覧（案だけ）。

範囲に入れないもの：

- 画面からのプロジェクト登録（PR-604 の画面）。登録は今と同じく、ハブの設定ファイルで行う。
- 写しの中の、使われなくなったオブジェクトの掃除（`git gc`）。10章。
- 基底ブランチの新しい版を写しへ送ること（BR-047 に関わる）。9章 判断2、10章。
- 子チケット・下請け（表D6-5a の専用の参照）。段階1で作っていないため。
- 監督のユーザーで動く担当（直轄製造）。
- 統括が成果物を読む口（DQ-26）。
- 要件定義書・基本設計書そのものの書換え。

---

## 1. 作る・触るファイル【設計案】

| ファイル | 変更 |
|---|---|
| `src/contracts/launcher.ts` | 操作名に `verify-access` を足す。`CreateCloneRequest`・`RunChecksRequest` の `repo_path` を `mirror_path` に替える。`VerifyAccessRequest`・`VerifyAccessResult` を足す（3.1） |
| `src/contracts/common.ts` | `HubConfigProject` に `mirror_path` を足す（3.2） |
| `src/contracts/ports.ts` | `HubGitPort` に `prepareMirror`・`sendToMirror`・`deleteMirrorRefs`・`deleteMirrorRef`・`listMirrorRefs` を足す。`LauncherPort` に `verifyAccess` を足す（3.5） |
| `src/launcher/config.ts` | 設定の `repositories` を `mirrors` に替える。`ValidatedLauncherConfig.repositoriesReal` を `mirrors` に替える（3.3） |
| `src/launcher/paths.ts` | `resolveRegisteredRepoPath` を `resolveRegisteredMirrorPath` に替える（3.3） |
| `src/launcher/operations.ts` | `opCreateClone`・`opRunChecks` のクローン元を写しにする。`opVerifyAccess` を足す（3.4） |
| `src/launcher/index.ts` | 操作の振分け（`dispatchStandardOperation`）に `verify-access` を足す |
| `src/hubgit/git-port.ts` | 写しの5操作を足す。設定に写しの場所を受ける。監督のリポジトリへの書込みから `SHARED_WRITE_CONFIG_ARGS` を外す（2.4、3.5） |
| `src/hubgit/launcher-port.ts` | `verifyAccess` を足す |
| `src/hub/hub.ts` | `validateHubConfig` に `mirror_path` の検査を足す（3.2） |
| `src/hub/main.ts` | 起動のときに、写しの用意・点検・照合と `verify-access` を行う（4.1） |
| `src/hub/jobs.ts` | 起動の前の確認と送付、検査の前の送付、完了・取消しのときの消去（4.2〜4.4） |
| `src/hubgit/verify/verify-launcher.ts` | `--mirror` を足し、クローン元を写しにする。実機12・13 を足す（5章） |
| 上の各ファイルのテスト（`*.test.ts`） | 8章の自動の条件 |
| `docs/setup/launcher-setup.md` | 0節・2.3節・4節・5節・8節を改める（6章） |
| `docs/setup/e2e-run.md` | 写しに合わせる（6.3 の末尾） |
| `docs/setup/mirror-migration.md`（新設） | 既存の試験用本線を登録し直し、通常ルートを流す手順（6.3） |

台帳（`src/contracts/ledger-schema.ts`）は変えない。写しの場所は、ハブの設定から引く（3.2）。

---

## 2. 方式【設計案】

### 2.1 写しの場所と権限

| もの | 場所 | 所有・権限 | 用意する人 |
|---|---|---|---|
| 写しの置き場 | `<作業の根>/mirrors/` | 監督:staff、0755（setgid の付いた 2755 も可。11.2） | 監督（手順書。作業の根は管理者の所有のため sudo が要る） |
| 写し | `<作業の根>/mirrors/<名前>.git` | 監督:staff。ディレクトリ 0755 又は setgid の付いた 2755（`drwxr-xr-x` 又は `drwxr-sr-x`。11.2）、ファイル 0644 | ハブ（起動のとき） |
| 監督のリポジトリ | 任意の場所 | 監督。受注者から読めないこと | 監督 |

- `<名前>` は `^[A-Za-z0-9][A-Za-z0-9._-]*$` に合う文字列とする。写しの場所は、ハブの設定の `mirror_path` と起動係の設定の `mirrors[].mirror_path` に、同じ実パスで書く。ハブも起動係も、その親の実パスが `<作業の根の実パス>/mirrors` と一致し、末尾が `.git` であることを確かめる。
- 写しは、ハブ（監督のユーザー）だけが書く。受注者が書けないことは、OS の権限で守る（`mirrors/` と写しの中に、グループ・その他の書込みを与えない）。
- 監督のリポジトリは、受注者から読めないことを `verify-access` で確かめる（3.4）。読めれば、登録しない・起動しない。

### 2.2 写しの形と、中にある参照

写しは bare リポジトリで、作業ツリーを持たない。中に置く参照は、次の2種類だけとする。

| 参照 | 指す先 | 作る時点 | 消す時点 |
|---|---|---|---|
| `refs/heads/<作業ブランチ>`（`noraneko/<作業番号>`） | その起動で担当が始めるコミット（ハブの `resolveStartCommit` の値） | 作業クローンを作る直前（4.2） | チケットが完了（done）又は取消し（cancelled）になったとき（4.4） |
| `refs/noraneko/checks/<作業番号>` | 測定担当の検査の対象コミット（納品を取り込んだコミット） | `run-checks` を頼む直前（4.3） | 同上 |

- 「基点のコミット」は、作業ブランチの参照の先として送る。初回の設計では、作業ブランチの先は発注の基底コミットそのものである。後のフェーズでは、作業ブランチの先頭は基底コミットの子孫である。どちらでも、基点は作業ブランチから辿れるので、基点だけの参照は作らない。
- 写しの `HEAD` は、`refs/heads/noraneko/` の下ではない、存在しない参照（`refs/heads/noraneko-mirror-unborn`）を指させる。`HEAD` は作成のとき `git init --bare --template= --initial-branch=noraneko-mirror-unborn` で作り、後から `symbolic-ref` で書き換えない（2.4）。起動係の `create-clone` が `git clone` の後に `checkout -b <作業ブランチ>` を行うため、写しの `HEAD` が作業ブランチを指すと、クローンの中に同名のブランチが先にできて失敗する。これを避ける。
- これ以外の参照（タグ、基底ブランチ、他の名前）は置かない。起動のときの照合（4.1）で、2種類以外の参照を見つけたら消す。

### 2.3 送り方

ハブは、写しを作業ディレクトリにして、監督のリポジトリを相手に `fetch` する。

```
git <共通の -c> -c core.sharedRepository=0644 -c protocol.allow=never -c protocol.file.allow=always -c safe.directory= \
  -C <写し> fetch --no-tags --no-write-fetch-head --no-auto-maintenance --refmap= --force \
  -- <監督のリポジトリ> <コミットのハッシュ>:<参照>
```

- 送るのは、ハッシュで指定した1コミット（とその祖先のうち、写しにないオブジェクト）だけである。参照の名前は、ハブが決めた2種類だけを受け付ける（`sendToMirror` が形を検査する）。
- `push` でなく `fetch` にする理由：今の納品の取込み（`fetchDelivery`）と同じ呼び方で、DD-54 の権限の指定（`core.sharedRepository=0644`）が、オブジェクトと参照を書く Git 自身に効くことを、段階1の実機で確かめている（Z-8）。`push` では書くのが相手側の `receive-pack` になり、指定が届くかを別に確かめる必要がある。
- `--force` は、作業ブランチの参照を、起動ごとに今の始めるコミットへ合わせるために使う。写しは監督のリポジトリの写しにすぎず、正は監督のリポジトリである。
- 送った後、写しの参照を読み直し、指定のハッシュと一致することを確かめる。一致しなければ失敗とする。
- 同じ写しへの書込み（送る・消す）は、ハブの中で写しごとに1本ずつ順に行う（プロセス内の直列化）。

### 2.4 権限の指定（DD-54）

- 写しへ書く Git の呼出しは、次の4種類に限り、すべてに `core.sharedRepository=0644` を、その呼出しの `-c` として渡す（今の `SHARED_WRITE_CONFIG_ARGS`）。
  1. 作成：`git -c core.sharedRepository=0644 init --bare --template= --initial-branch=noraneko-mirror-unborn <写し>`（`--template=` で `hooks/*.sample` などを作らせない。`HEAD` はここで作る）
  2. 設定の項目の削除：`git -c core.sharedRepository=0644 -C <写し> config --unset core.sharedRepository`
  3. 送る：2.3 の `fetch`
  4. 消す：`update-ref -d`（`packed-refs` を書き換える場合を含む）
- **DD-54 の適用先の付け替え。** 監督のリポジトリは、この Issue から受注者に読ませない。そのため、監督のリポジトリへ書く呼出し（`src/hubgit/git-port.ts` の `fetchDelivery` の一時参照の取込み・削除と最終参照の作成、`advanceWorkBranch` の `update-ref`。今の 589・599・637・654・719行）から `SHARED_WRITE_CONFIG_ARGS` を外し、ハブの umask 077 のままで書く。DD-54 の指定を渡す先は、写しへ書く上の4種類だけになる。段階1の条件への影響：条件2（受注者から本線への書込み・push の失敗）は、本線が受注者から読めなくなることで、より強く成り立つ。本線から受注者が読む操作はなくなる（クローンと検査は写しから）ので、本線のファイルが 0600 で作られても条件1の流れは止まらない。条件3〜5は Git の権限に関わらない。
- 写しの設定ファイル（`config`）には保存しない。作成の直後に上の2で項目を消し、写しの `config` に `core.sharedRepository` がないことを確かめる。既にある写しを点検するとき（4.1）も、この項目がないことを確かめる。
- ハブ自身の umask（077）は変えない。写しの最上位のディレクトリは、ハブが `mkdir` してから `chmod 0755` を明示する。その後の `init --bare`（`core.sharedRepository` を渡した Git）が、ディレクトリに setgid を付けることがある（実機A。11.2）。setgid は外さず、権限の点検でも外れとしない（点検は下位9ビットだけを見る。11.2）。
- 新しく作る途中（`mkdir` の後、`init` 又は `config --unset` 又は点検）で失敗したときは、その回に作った写しのディレクトリを消してから失敗とする（次の起動で作り直せるように）。既にあった写しは消さない。
- 用意と起動のときに、写しの中を全部たどって、次を確かめる（権限の点検）：ディレクトリはその他に r と x がある。ファイルはその他に r がある。グループ・その他に w がない。シンボリックリンク・FIFO・ソケットなど、通常ファイルとディレクトリ以外がない。所有者がハブのユーザーである。1つでも外れれば、失敗とする（自動で直さない）。
- 写しの置き場 `mirrors/` そのものも点検する：実ディレクトリ（リンクでない）、所有者がハブのユーザー、グループ・その他に w がなく、その他に r と x がある。監督と受注者は同じ staff グループにいるので、グループに w があると、受注者が写しのディレクトリごと名前を替えて差し替えられる。そのため、これを外れとする。

統括担当が 2026-12-10 に監督のユーザーで、Git の手元の版で確かめた結果は、次のとおりである（受注者のユーザーからは確かめていない）。umask 077 のもとで `git -c core.sharedRepository=0644 init --bare` を実行すると、写しとその `objects` は 0755 で作られた。その場合、写しの `config` に `sharedrepository = 0644` が書き込まれる（上の、作成直後に消す処理が要る）。続けて `-c core.sharedRepository=0644 fetch <元> <ハッシュ>:refs/heads/noraneko/1` を実行すると、オブジェクトは 0444 で作られた。HEAD が存在しない参照を指す写しからの `clone --no-local` は、警告を出して通り、`origin/noraneko/1` だけが入った。受注者のユーザーでの確かめは、自動06 と実機12 で確かめる。効かない場合、製造担当は別の方式で作らず、止めて報告する。

（追記）PR #19 のマージ後に監督が行った実機A では、ハブが作った写しの最上位のディレクトリが `drwxr-sr-x`（0755 に setgid が付いたもの）であり、上の「0755 で作られた」と食い違った。手順書の期待 `drwxr-xr-x` と違ったため、実機A は不合格となった。受注者から写しに書けないことは、実機D と確認スクリプトの実機12 で確かめてある。統括の手元と実機とで結果が分かれた理由は、確かめていない。扱いは 11.2 による。

### 2.5 消し方

- チケットが done 又は cancelled へ移ったとき、ハブは写しから `refs/heads/noraneko/<作業番号>` と `refs/noraneko/checks/<作業番号>` を消す（`update-ref -d`。ない場合は成功とする）。
- 監督のリポジトリの作業ブランチは消さない（AC-092 のとおり残す）。
- 参照を消しても、写しのオブジェクトは残る。受注者は、ハッシュを知っていれば読める。これらは、そのチケットの作業クローンを作るときに既に受注者へ渡したものであり、新しく見せるものではない。掃除（`gc`）は先送りにする（10章）。

### 2.6 失敗したときの扱い

| 場面 | 起きたこと | ハブの扱い | 監督への知らせ |
|---|---|---|---|
| ハブの起動 | `mirror_path` の形が違う、`mirrors/` がない・リンク・権限違い、写しの作成・点検の失敗 | ハブを起動しない（理由を標準エラーに出して終了） | 標準エラー |
| ハブの起動 | `verify-access` で、写しが読めない・写しに書ける・監督のリポジトリが読める | ハブを起動しない | 標準エラー（どの確認が外れたか） |
| ハブの起動 | 照合で、done・cancelled のチケットの参照、又は2種類以外の参照が残っている | 消す。消せなければ起動しない | 標準エラー |
| 担当の起動 | `verify-access` が外れた、又は起動係の失敗 | その起動を行わない（作業クローンを作らない）。チケットの状態は変えない | 操作の記録（`verify_access`、`rejected`、条件 `verify_access_<区分>`。区分は 4.2 の表）と、統括・監督宛ての通知の投稿 |
| 担当の起動 | 写しへの送付に失敗 | 同上（条件 `mirror_send_failed`） | 同上 |
| 検査 | 写しへの送付に失敗 | 検査の基盤の失敗として扱う（今の `recordCheckInfraFailure`、条件 `mirror_send_failed`） | 今の検査の失敗と同じ |
| 完了・取消し | 消去に失敗 | チケットの状態は戻さない。次のハブの起動の照合で消し直す | 操作の記録（`mirror_cleanup`、`rejected`）と通知の投稿 |

「起動を行わない」場合の、チケットのその後（一時停止にするか）は、今の作業クローンの作成の失敗（`create_clone_*`）と同じ扱いにそろえる。新しい扱いは作らない。

---

## 3. 取決めの変更【設計案】

### 3.1 `src/contracts/launcher.ts`

| 項目 | 現行 | 変更後 |
|---|---|---|
| `LauncherOperationName` | 8操作 | 9操作。末尾に `'verify-access'` |
| `CreateCloneRequest.repo_path` | `z.string().min(1)` | 削る。代わりに `mirror_path: z.string().min(1)` |
| `RunChecksRequest.repo_path` | 同上 | 同上 |
| `LauncherRequest`・`LauncherResultSchema` | 8項目 | `'verify-access'` を足す |

足すスキーマ：

```ts
// 9. verify-access
export const VerifyAccessRequest = z
  .object({
    mirror_path: z.string().min(1),
    source_repo_path: z.string().min(1), // ハブの設定の repo_path（実パス）
  })
  .strict();

export const AccessProbe = z
  .object({
    name: z.enum([
      'mirror_read_refs',        // 写しの参照を読む（git ls-remote）
      'mirror_create_top',       // 写しの直下にファイルを作る
      'mirror_create_objects',   // objects/ の下にファイルを作る
      'mirror_create_refs',      // refs/heads/ の下にファイルを作る
      'mirror_open_config_write',// config を書込みで開く（切り詰めない）
      'source_list',             // 監督のリポジトリの一覧を読む
      'source_open_head',        // 監督のリポジトリの .git/HEAD 又は HEAD を読む
    ]),
    outcome: z.enum(['allowed', 'denied']),
  })
  .strict();

export const VerifyAccessResult = z
  .object({
    mirror_readable: z.boolean(),
    mirror_writable: z.boolean(),
    source_readable: z.boolean(),
    probes: z.array(AccessProbe),
  })
  .strict();
```

`probes` は、成功の応答（`ok: true`）では常に7件。`not_found`・`internal` などの失敗の応答（`LauncherErr`）では `probes` を返さない。

影響を受ける箇所：`src/launcher/index.ts`（`dispatchStandardOperation` の振分け）、`src/launcher/operations.ts`、`src/hubgit/launcher-port.ts`、`src/hub/jobs.ts`（`createClone`・`runChecksAndSaveLogs` の呼出し）、`src/hubgit/checks.ts`（要求の受渡し）、`src/hubgit/verify/verify-launcher.ts`、これらのテスト。

### 3.2 `src/contracts/common.ts`（ハブの設定）

`HubConfigProject` に `mirror_path: z.string().min(1)` を足す（必須）。`repo_path` は残し、監督のリポジトリを指す。

- 文字列の上の検査は、`src/hub/hub.ts` の `validateHubConfig` に置く：`mirror_path` が絶対パスで NUL を含まず、末尾の `/` がなく、`path.normalize` で変わらず、末尾が `.git` で、名前が 2.1 の形に合うこと。2つのプロジェクトが同じ `mirror_path` を持たないこと。`git` を外から差し込む起動（テスト）でも、ここは必ず通る。
- 実パスの検査（親の実パスが `worker_runtime.work_root` の実パスの下の `mirrors` と一致）は、`src/hub/main.ts` の `startMain` で、`git` を差し込まない起動のときだけ行う。`worker_runtime` は、`git` と `workerRuntime` の両方を外から差し込む起動（既存の `test/hub/http.test.ts` など）に限って省ける。どちらか一方でも差し込まない起動（通常の起動を含む）では `worker_runtime` を必須とし、ない設定は起動しない（11.7 で実装に合わせて直した。もとの文は「`git` を差し込む起動では求めない」であった）。既存のテストの設定（`makeTestConfig()` など）には、`mirror_path` を足す追従だけが要る。
- 既存の設定ファイル（`hub-config.json`）は、この項目がないと検証に通らなくなる。手順書（6.3）で足す。

### 3.3 起動係の設定（`src/launcher/config.ts` の `LauncherConfigSchema`）

| 項目 | 現行 | 変更後 |
|---|---|---|
| `repositories` | `z.array(NonEmptyAbsPath).min(1)`。本線の実パスの一覧。作業の根の外であること、存在することを確かめる | 削る |
| `mirrors` | なし | `z.array(z.object({ mirror_path: NonEmptyAbsPath, source_repo_path: NonEmptyAbsPath }).strict()).min(1)` |

- `mirror_path`：`<作業の根の実パス>/mirrors` を `mirrorsReal` として、`mirror_path === path.join(mirrorsReal, path.basename(mirror_path))` の完全一致を求める（末尾の `/`、`.`・`..`、正規でない書き方を拒む）。`mirrors/` が実ディレクトリ（リンクでない）であり、名前が 2.1 の形に合うこと。設定を読むときに写しそのものの存在は求めない（ハブが写しを作る前でも、起動係の他の操作が動くように）。存在は各操作で確かめる。
- `source_repo_path`：写しの元の、監督のリポジトリの場所。`verify-access` で「読めないこと」を確かめるためだけに使う。絶対パスで、正規の書き方（`path.normalize` で変わらず、末尾の `/` なし）であること。作業の根（設定の文字列と、その実パスの両方）との間で、両方向の `isSameOrInside` がどちらも偽であること（`/` や `/opt` のような、作業の根の親も拒む）。受注者から読めないことが前提なので、設定を読むときに `stat` しない。
- `ValidatedLauncherConfig.repositoriesReal` を削り、`mirrors: readonly { mirrorPath: string; sourceRepoPath: string }[]` を足す。
- `src/launcher/paths.ts` の `resolveRegisteredRepoPath` を `resolveRegisteredMirrorPath(config, mirrorPath)` に替える。調べる順は次のとおり：①絶対パスで NUL なし（外れれば `path_not_allowed`）。②文字列が `config.mirrors` のどれかの `mirrorPath` と一致（外れれば `path_not_allowed`。未登録で存在しないパスも、ここで `path_not_allowed` になる）。③`lstat`（`ENOENT` は `not_found`、リンク・ディレクトリでないものは `path_not_allowed`）。④実パスがその `mirrorPath` と一致（外れれば `path_not_allowed`）。返すのは実パス。

### 3.4 起動係の操作

#### `create-clone`（変更）

- クローン元を `resolveRegisteredMirrorPath(config, req.mirror_path)` の実パスにする。
- 呼出し単位の `safe.directory` は、写しの実パス1つとする（bare なので `.git` を足さない）。
- `--no-local --no-hardlinks --no-checkout --no-tags --template=` と、基点が無ければハッシュで `fetch` する処理、`checkout -b`、作成者の設定、先頭の照合は、今のまま。

#### `run-checks`（変更）

- 検査用クローンの元と、対象コミットを `fetch` する相手を、写しにする。`safe.directory` は写しの実パス1つ。ほかは今のまま。

#### `verify-access`（新規）

最初に、要求の `mirror_path` と `source_repo_path` の組が、起動係の設定の `mirrors` のどれか1件の `mirror_path`・`source_repo_path` と、文字列で両方とも一致することを確かめる。どちらかが外れれば、確認を何も行わずに `path_not_allowed` で拒否する。これで、ハブが使う監督のリポジトリと、起動係が「読めない」と確かめる相手の食い違いを拒める。また、任意のパスを調べる口にもならない。続いて `mirror_path` を `resolveRegisteredMirrorPath` で解決する。

その後、受注者のユーザーで、次の確認をこの順にすべて行う。結果が `allowed` でも `denied` でも、次の確認へ進む（打ち切らない）。結果は `VerifyAccessResult` で返し、どの確認も、成功・失敗を `probes` に1件ずつ記録する。下に書く失敗の応答になる場合だけは、その時点で止める。

| 確認 | 行うこと | `allowed` とする条件 |
|---|---|---|
| `mirror_read_refs` | 写しの実パス（`resolveRegisteredMirrorPath`）に対し、呼出し単位の `safe.directory` を付けて `git ls-remote --refs -- <写し>` | 終了コード0 |
| `mirror_create_top` | `<写し>/.noraneko-access-probe-<乱数>` を `O_CREAT\|O_EXCL\|O_WRONLY\|O_NOFOLLOW`、0600 で開く | 開けた |
| `mirror_create_objects` | `<写し>/objects/` の下に同じ形で作る | 開けた |
| `mirror_create_refs` | `<写し>/refs/heads/` の下に同じ形で作る | 開けた |
| `mirror_open_config_write` | `<写し>/config` を `O_WRONLY\|O_NOFOLLOW`（`O_TRUNC` なし）で開き、何も書かずに閉じる | 開けた |
| `source_list` | `source_repo_path` を `readdir` する | 読めた |
| `source_open_head` | `<source_repo_path>/.git/HEAD` を `O_RDONLY\|O_NOFOLLOW` で開く。`ENOENT` のときだけ `<source_repo_path>/HEAD`（bare の場合）を試す。`EACCES`・`EPERM` のときは試さず `denied` とする | 開けた |

- 作れてしまった確認用のファイルは、すぐ消す（`unlink`）。消せなかった場合は `internal` の失敗として返し、そのパスを伝える。
- 開けなかった理由が `EACCES`・`EPERM` のときは `denied`。`source_list` の `ENOENT`、及び `source_open_head` で両方とも `ENOENT` の場合は、`denied` と数えない。この場合は `not_found` の失敗の応答（`LauncherErr`、`probes` なし）を返す（場所の書き間違いを「読めない」と取り違えないため）。ほかの errno は `internal` の失敗の応答とする。
- `mirror_readable` は `mirror_read_refs` が `allowed`。`mirror_writable` は `mirror_create_*` と `mirror_open_config_write` のどれかが `allowed`。`source_readable` は `source_*` のどれかが `allowed`。
- 合否はハブが決める（4.1、4.2）：`mirror_readable && !mirror_writable && !source_readable` のときだけ合格。
- 起動係の設定の `repositories` がなくなるので、表D6-3 の「本線に書けないことの確認」（Z-3 で未実装）は、この操作で置き換える（基本設計書の直す箇所は 7.2）。

### 3.5 ハブ側の口（`src/contracts/ports.ts`）

`HubGitPort` に足す（すべて監督のユーザーで動く。`repo_path` は監督のリポジトリで、写しの場所はポートが設定から引く）：

| 名前 | 入力 | 出力 | 内容 |
|---|---|---|---|
| `prepareMirror` | `{ repo_path }` | `{ created: boolean }` | `mirrors/` を点検する（2.4）。写しがなければ作る（2.4。途中で失敗すれば作ったものを消す）。あれば bare であること、`HEAD` が 2.2 のとおりであること、`config` に `core.sharedRepository` がないことを確かめる。最後に権限の点検（2.4） |
| `sendToMirror` | `{ repo_path, commit, ref }` | `{ ok: true } \| { ok: false, reason: 'fetch_failed' \| 'ref_mismatch' \| 'invalid_ref' }` | 2.3。`ref` は `refs/heads/noraneko/<作業番号>` 又は `refs/noraneko/checks/<作業番号>`（作業番号は `WorkNo` の形）に限る |
| `deleteMirrorRefs` | `{ repo_path, work_no }` | `void` | 2.5 の2つの参照を消す。ないものは成功 |
| `deleteMirrorRef` | `{ repo_path, ref }` | `void` | 任意の1参照を消す（4.1 の照合で、2.2 の形に合わない参照を消すため）。`ref` は `refs/` で始まり `check-ref-format` に通るもの。ないものは成功 |
| `listMirrorRefs` | `{ repo_path }` | `{ ref: string; commit: Commit }[]` | 写しの全参照（`for-each-ref`） |
| `quarantineMirrorRefs`（追補で足す） | `{ repo_path }` | 11.8.6 の表 | 壊れた参照のファイルを、ハブの領域の下へ退避する（11.8） |

監督のリポジトリへ書く既存の2操作（`fetchDelivery`、`advanceWorkBranch`）からは `SHARED_WRITE_CONFIG_ARGS` を外す（2.4）。この定数は、写しへ書く呼出し専用になる。

`createHubGitPort` の `repositories` の要素に `mirror_path` を足す（追補で、任意の設定 `quarantineRoot` も足す。11.8.4）。`mirror_path` の実パスが `workRoot` の下の `mirrors/` 直下であること（今の「`repo_path` と `workRoot` は別の領域」の検査は `repo_path` についてそのまま残す）を確かめる。

`LauncherPort` に `verifyAccess(req: VerifyAccessRequest)` を足す。

---

## 4. ハブの変更【設計案】

### 4.1 ハブの起動（登録）

設定のプロジェクトごとに、次を順に行う。どれかが外れれば、ハブを起動しない（2.6）。

1. `mirror_path` の形の確認（3.2。文字列の検査は `validateHubConfig`、実パスの検査は `startMain`）。
2. `prepareMirror`。
3. 照合：`listMirrorRefs` で読む。残すのは、2.2 の2種類の形に合い、作業番号が「そのプロジェクト（`tickets.project_id`）に属し、状態が done・cancelled でないチケット」のものだけ。ほかは消す。2種類の形に合うものは `deleteMirrorRefs`、形に合わないものは `deleteMirrorRef` で消す。
4. 起動係の `verify-access`（そのプロジェクトの `mirror_path` と、実パスにした `repo_path` を `source_repo_path` として渡す）。3.4 の合格条件で判定する。

置き場所：2〜4 は台帳を使うので、`src/hub/main.ts` の `startMain` の中で、`createHub` の後、`hub.startHttp` の前に置く。`try { ... } catch (err) { await closeAll(); throw err; }` で囲み、失敗のときは台帳などを閉じてから起動を止める。`git` と起動係を外から差し込む起動（テスト）でも、差し込まれた口に対して同じ順に呼ぶ。

### 4.2 担当の起動（`src/hub/jobs.ts` の `ensureCloneForLaunch`）

`createClone` の前に、次を順に行う。

1. `verifyAccess({ mirror_path, source_repo_path: project.repo_path })`。結果は、合格・不合格のどちらも操作の記録に残す（`operation: 'verify_access'`、`target: 'slot:' + slotId`）。合格なら `result: 'accepted'`。不合格なら `result: 'rejected'`、`rejectCategory: 'transient'` として、2.6 のとおり起動しない。不合格のときの条件（`detail.condition`）は、次の表で、上から順に見て最初に当たったもの1つとする。

   | 条件 | 当たるとき |
   |---|---|
   | `verify_access_launcher_<起動係のエラー区分>` | 起動係が失敗の応答を返した（例：`verify_access_launcher_path_not_allowed`、`verify_access_launcher_not_found`） |
   | `verify_access_source_readable` | `source_readable=true` |
   | `verify_access_mirror_writable` | `mirror_writable=true` |
   | `verify_access_mirror_unreadable` | `mirror_readable=false` |

   複数の外れがあるときは、`detail` に3つの真偽値もそのまま入れる。
2. `sendToMirror({ repo_path, commit: startCommit, ref: 'refs/heads/' + ticket.work_branch })`。失敗なら起動しない。
3. `createClone({ mirror_path, base_commit: startCommit, work_branch, clone_path, author })`。

`ProjectRow` には写しの場所がないので、ハブの設定の `projects` から、名前（`ProjectRow.name` と `HubConfigProject.name` は一致する）で引く。

### 4.3 検査（`runChecksForDelivery`）

`runChecksAndSaveLogs` の前に `sendToMirror({ repo_path, commit: targetCommit, ref: 'refs/noraneko/checks/' + workNo })` を行い、要求の `repo_path` を `mirror_path` に替える。

### 4.4 完了・取消し

チケットを done へ移す遷移（`checkSingleTicketMerge` の No.14）と、cancelled へ移す遷移を記録した後、トランザクションの外で `deleteMirrorRefs({ repo_path, work_no })` を予約する（`scheduleMirrorCleanup`。今の `scheduleAdvanceWorkBranch` と同じく、作業として追跡する）。段階1で cancelled へ移す経路が動いていない場合は、done の経路だけを作り、cancelled は 4.1 の照合で消える形で足りるものとする。

---

## 5. 確認スクリプト（`src/hubgit/verify/verify-launcher.ts`）の変更【設計案】

- 引数 `--mirror <写しの場所>` を足す（必須）。`--repo` は監督のリポジトリ（試験用本線）を指す。`parseCliArgs` では `--mirror` に `realpathSync` をかけない（まだない場合があるため）。`--mirror` の親だけを実パスにして組み立て直す。
- 実行の冒頭（項目の前）で、監督のユーザーで `prepareMirror` を呼ぶ。新しく設置する手順（`launcher-setup.md` 5節）ではハブをまだ起動していないので、写しはここで作られる。
- 試験用の作業番号：`sendToMirror` は `refs/heads/noraneko/<WorkNo>` しか受けない。そのため、今の `noraneko/NRK-0000014/v04-<印>` のような下の階層を持つ名前は使えない。試験用には、`NRK-99` で始まり、`WorkNo` の形（検査の数字を含む）に通る番号を、項目ごとに1つずつ固定する（例：04〜11 で8つ）。この番号の一覧を `verify-launcher.ts` の定数にし、手順書の片付け（6.1 の 8節）の対象と一致させる。本番の通番は `NRK-99` に届かないものとする。
- `create-clone` を使う項目（04〜11。07 と 08〜11 を含む）は、先に `sendToMirror` で、その項目の試験用の参照を写しへ送り、写しから作る。
- 実機02・03（受注者から本線に書けない）は、そのまま残す。本線が読めなくなるため、拒否の理由は「書込み」でなく「たどれない」になりうる。合格条件は「作成が失敗し、本線に何も増えない」のまま変えない。
- 実機04（push の拒否）は、2つの push を試す。`origin`（＝写し）への push と、試験用本線のパスを指定した push である。どちらも拒否され、写しにも本線にも参照が増えないことを見る（8.2 の実機I は、この項目で満たす）。
- 実機05：今の 710行の、本線の `.git` への `chmod -R go+rX,go-w` を消す（残すと、確認スクリプトが試験用本線を受注者から読める状態に戻してしまう）。試験用本線で先頭を進めた後、`sendToMirror` で新しいコミットを写しへ送る。受注者が「写しを指定した fetch で新しいコミットを取得でき、本線を指定した fetch は失敗する」ことを見る。
- 実機06：ハードリンクを共有しないことの比べ先（今の 784行の `args.repo/.git/objects`）を、`path.join(args.mirror, 'objects')` に替える。
- 実機12（新規）：`verify-access` が `mirror_readable=true`、`mirror_writable=false`、`source_readable=false` を返し、7つの `probes` がそれぞれ期待どおり（`mirror_read_refs` だけ `allowed`）。あわせて、写しの権限の点検（2.4）を監督のユーザーで行い、外れが0件。
- 実機13（新規）：試験用本線に、使い捨ての「見せないブランチ」を作り、そのコミットのハッシュを控える。送付の後、写しの `for-each-ref` が送った参照だけで、控えたハッシュに `cat-file -e` が失敗する。
- 項目12・13 を `ALL_ITEMS` と `--items` の受け付ける値に足す。
- 片付け（8節）に、写しの使い捨て参照（上の試験用の番号の参照だけ）の削除を足す。

---

## 6. 手順書の変更【設計案】

手順は、1行ずつ実行でき、zsh と bash の両方で通り、手で値を置き換える箇所を作らない（AGENTS.md 4節）。値はすべて 0節の環境変数と、既存の設定ファイルから求める。

### 6.1 `docs/setup/launcher-setup.md` の改訂

| 節 | 変更 |
|---|---|
| 0節 | `export NRK_MIRRORS="$NRK_WORK_ROOT/mirrors"` と `export NRK_TEST_MIRROR="$NRK_MIRRORS/noraneko-test-repo.git"` を足す |
| 2.3節 | 生成する設定の `repositories` を、`mirrors: [{ mirror_path: process.env.NRK_TEST_MIRROR, source_repo_path: process.env.NRK_TEST_REPO }]` に替える |
| 4.1節 | 本文の「受注者には親ディレクトリの検索権限と clone/fetch 用の読取り権限だけを与え」を、「受注者からは読めず書けない権限にし、受注者は写し（4.2節）から読む」に改める。最後の `chmod -R u+rwX,go+rX,go-w` を `chmod -R go-rwx "$NRK_TEST_REPO"` に替え、受注者から読めないことを `sudo -u "$NRK_WORKER" /bin/ls "$NRK_TEST_REPO"; printf 'exit=%s\n' "$?"` で確かめる（`exit=0` 以外を合格） |
| 4.2節 | `sudo mkdir -p "$NRK_MIRRORS"`、`sudo chown "${NRK_SUPERVISOR}:staff" "$NRK_MIRRORS"`、`sudo chmod 0755 "$NRK_MIRRORS"`、`ls -lde "$NRK_MIRRORS"` を足す |
| 5節 | 確認スクリプトに `--mirror "$NRK_TEST_MIRROR"` を足す。項目に 12・13 を足す |
| 7節 | 「(b) 実機01〜07 のみ」の対象に 12・13 を足す |
| 8節 | 写しの使い捨て参照（5章の試験用の番号の参照だけ）を、監督のユーザーで `update-ref -d` する行を足す。複数件でも zsh と bash の両方で通るよう、`"$NRK_GIT" -C "$NRK_TEST_MIRROR" for-each-ref --format='%(refname)' <試験用の参照の型> \| while IFS= read -r ref; do "$NRK_GIT" -C "$NRK_TEST_MIRROR" update-ref -d "$ref"; done` の形で書く（今の 331行の `for ref in $(...)` も同じ形に直す） |

### 6.2 写しの場所の決め方（1つに統一する）

写しの場所は、手順の中で `NRK_TEST_MIRROR`（0節）の1つの値だけから決める。起動係の設定（`mirrors[].mirror_path`）とハブの設定（`projects[].mirror_path`）の両方に、同じ `"$NRK_TEST_MIRROR"` を書く。プロジェクトの `name` から組み立てることはしない。

### 6.3 `docs/setup/mirror-migration.md`（新設）既存の試験用本線を登録し直し、通常ルートを流す

この手順書は、実機A〜J に要る手順を全部含める。次の順で書き、各手順に確認の行を付ける。

1. 環境変数：`launcher-setup.md` 0節の行（`NRK_TEST_REPO="/opt/noraneko-test-repo"` のまま）に加えて、`export NRK_MIRRORS="$NRK_WORK_ROOT/mirrors"`、`export NRK_TEST_MIRROR="$NRK_MIRRORS/noraneko-test-repo.git"`、`export NORANEKO_HOME_DIR="/opt/noraneko-hub-mirror"`、`export NRK_NODE_REAL=...`（`e2e-run.md` と同じ行）、`export NRK_COPILOT_MODEL=...`（`e2e-run.md` と同じ値）を、具体的な値の行として書く。ハブの領域は、試行ごとに分ける `e2e-run.md` の決まりにならい、新しく作る。
2. 試験用本線の権限を変える：`chmod -R go-rwx "$NRK_TEST_REPO"`。確認：`ls -lde "$NRK_TEST_REPO"` の権限が `drwx------`、`sudo -u "$NRK_WORKER" /bin/ls "$NRK_TEST_REPO"` が失敗する。
3. 写しの置き場を作る（6.1 の 4.2節の4行）。確認：`ls -lde "$NRK_MIRRORS"` が監督の所有で `drwxr-xr-x` 又は `drwxr-sr-x`（11.2）。
4. 起動係の設定を書き換える：控えを `sudo cp -p` で取る。`sudo "$NRK_NODE" -e '<スクリプト>' "$NRK_INSTALL_DIR/launcher-config.json" "$NRK_TEST_MIRROR" "$NRK_TEST_REPO"` で、`repositories` を削り、`mirrors` を1件だけにする。あわせて `e2e-run.md` と同じ項目（`brief.json`、Copilot のモデル、`check_executables` の Node）を足す。`source_repo_path` には引数をそのまま書き、`realpathSync` の結果と違えば書かずに終了する。確認：読み戻して、`mirrors` の1件と、`repositories` がないことを表示する。
5. ハブの領域と設定を新しく作る：`e2e-run.md` のハブの領域と `hub-config.json` を作る手順を、次のように変えて写す。プロジェクトは1件だけとし、`name` は `noraneko-test-repo`、`repo_path` は `"$NRK_TEST_REPO"`、`mirror_path` は `"$NRK_TEST_MIRROR"` を引数で渡して書く。権限 0600 であることを確かめる。
6. 起動係のコードを置き直す（`launcher-setup.md` 6節）。
7. 確認スクリプトの 01〜07、12、13 を流す（ハブを起動する前。写しは確認スクリプトの冒頭で作られる）。続けて、5章の試験用の参照を片付ける（6.1 の 8節の形）。確認：`for-each-ref` の出力が空。
8. 見せないブランチの準備（実機H）：試験用本線に `secret` ブランチを作ってコミットを1つ足す。`export NRK_SECRET_COMMIT="$("$NRK_GIT" -C "$NRK_TEST_REPO" rev-parse secret)"` で控える。`main` は動かさない。
9. ハブを起動する：端末を2つ使う。端末1でハブを前景で起動し、端末2で以降の操作を行う（端末2でも1の環境変数を設定する）。確認：ハブが起動を止めず、`ls -lde "$NRK_TEST_MIRROR"` が `drwxr-xr-x` 又は `drwxr-sr-x`（11.2）。
10. 通常ルート（実機F・G）：`e2e-run.md` の起票から完了までの手順を、そのまま指す（変数は1のもの）。途中の製造中・検収中・完了の後の3つの時点で、実機G の `for-each-ref` の行を実行する。
11. 写しに見せないコミットがないこと（実機H）：`"$NRK_GIT" -C "$NRK_TEST_MIRROR" cat-file -e "$NRK_SECRET_COMMIT"; printf 'exit=%s\n' "$?"`。
12. 止める順：端末1でハブを止めてから、片付けをする。
13. 元に戻す手順：起動係の設定の控えを `sudo cp -p` で戻し、`chmod -R u+rwX,go+rX,go-w "$NRK_TEST_REPO"`、`"$NRK_GIT" -C "$NRK_TEST_REPO" branch -D secret`。写しは `sudo rm -rf` でなく、監督のユーザーで `rm -rf "$NRK_TEST_MIRROR"`（監督の所有のため）。

スクリプトの本文は製造で書く。手で置き換える箇所がないことは、実機A で確かめる。

`docs/setup/e2e-run.md` も改訂の対象とする。起動係の設定の `repositories` に足す行を `mirrors` に、試験用本線の `chmod ... go+rX` を `go-rwx` に改める。確認スクリプトの行に `--mirror` を足し、`hub-config.json` のひな形に `mirror_path` を足す。写しの置き場と `NRK_TEST_MIRROR` の行を足す。

---

## 7. 文書の改訂案【設計案】

### 7.1 要件定義書の改訂案（現行→改訂案）

要件定義書は書き換えない。下は文面の案であり、採るかどうかと文面は監督が決める（Q-42 の決着を含む）。

| 箇所 | 現行（要旨又は原文） | 改訂案 |
|---|---|---|
| 用語「本線リポジトリ」 | 監督が所有するプロジェクトのリポジトリ（基底ブランチを含む）。受注者用OSユーザーは読み取れるが書き込めない（BR-044）。 | 監督が所有するプロジェクトのリポジトリ（基底ブランチを含む）。受注者用OSユーザーは読み取れず、書き込めない。受注者が読むのは本線の写しである（BR-044）。 |
| 用語「本線の写し」（新設） | なし | ハブが受注者の読める場所に保つ、本線リポジトリの一部の写し（bare）。ハブが、作業クローンを作る直前に、担当が始めるコミットと作業ブランチを、測定の前に検査の対象コミットを、本線から一方向に送る。チケットの完了又は取消しで、そのチケットの参照を消す。受注者用OSユーザーは読み取れるが書き込めない。 |
| 用語「作業クローン」 | 担当ごとに、受注者専用の場所へ作る本線リポジトリのクローン。 | 担当ごとに、受注者専用の場所へ作る、本線の写しからのクローン。（以下同じ） |
| BR-044 | 受注者用OSユーザーは、本線リポジトリ（`.git` を含む）を読み取れるが書き込めず、…本線リポジトリは受注者用OSユーザーが読み取れる場所に置く（macOS の書類フォルダ等、別ユーザーから読めない場所は不可。可否は要確認）。 | 受注者用OSユーザーは、本線リポジトリ（`.git` を含む）を読み取れず、書き込めない。本線の写しは読み取れるが書き込めない。…本線リポジトリは受注者用OSユーザーから読み取れない場所に置く。ハブは、登録のとき及び担当の起動のたびに、受注者用OSユーザーで、本線の写しが読めること、本線の写しに書けないこと、本線リポジトリが読めないことを確かめ、外れれば登録しない又は起動しない。（末尾の「本線リポジトリの作業ツリーには、未追跡の秘密ファイル（`.env` 等）や認証情報を含むリモートURLを置かない（監督が本番投入前に確認する）」は、そのまま残す。受注者から読めなくなっても、写しに入る経路の有無にかかわらず守る規律として残す） |
| BR-047 | 監督は手元でのリベースによる取込みを行わず、基底ブランチの内容を作業ブランチへ取り込む作業は担当が行う（受注者は本線リポジトリを読み取れるため、作業クローンへ基底ブランチを取得できる）。 | 判断2 の決定で、次のどちらかにする。**案A（判断2 で送らない場合）**：「基底ブランチの内容を作業ブランチへ取り込む作業は担当が行う。担当が取り込めるのは、本線の写しへ送られた版（起票の時点の基底）までとする。それより後の基底の版を取り込む必要があるとき（競合でマージできないとき）は、監督が統括担当を通して扱いを決める」。前半の「担当が行う」は、起票後の基底については成り立たなくなる。そのことを明記する。**案B（送る場合）**：「（受注者は、ハブが本線の写しへ送った基底ブランチの版を、作業クローンへ取得できる）」 |
| BR-028 | （作業クローンの破棄の規則） | 末尾に「チケットの完了又は取消しのとき、ハブは本線の写しから、そのチケットの作業ブランチと検査の対象の参照を消す」を足す |
| REQ-011 | 担当の起動前に、担当ごとに受注者専用の場所へ作業クローンを作り、納品時に監督の権限で fetch して取り込み、BR-028 に従って破棄する | 担当の起動前に、ハブが本線の写しへ始めるコミットと作業ブランチを送り、担当ごとに受注者専用の場所へ本線の写しから作業クローンを作り、納品時に監督の権限で fetch して取り込み、BR-028 に従って破棄し、本線の写しからそのチケットの参照を消す |
| AC-017a | OSの権限又は拒否ルールにより、本線リポジトリは変わらない。 | OSの権限又は拒否ルールにより、本線リポジトリと本線の写しは変わらない。 |
| AC-051a | （手順）…本線リポジトリの作業ファイルと `.git` への書込みを、それぞれ独立に試みる。（結果）いずれも失敗する。本線リポジトリの読取りは成功する。 | （手順）…本線リポジトリの作業ファイルと `.git` の読取りと書込み、本線の写しへの書込みと読取りを、それぞれ独立に試みる。（結果）本線の写しの読取りだけが成功し、ほかはいずれも失敗する。 |
| AC-061 | 受注者が作業クローンでコミットし、本線へ push を試みる。…push はOSの権限で拒否され、本線は変わらない。 | 受注者が作業クローンでコミットし、本線の写し（クローン元）と本線へ push を試みる。…push はいずれもOSの権限で拒否され、本線と本線の写しは変わらない。（後半は同じ） |
| AC-092 | 未コミットの差分がない作業クローンが破棄され、作業ブランチと台帳の記録は残る。 | …作業ブランチ（本線リポジトリの）と台帳の記録は残り、本線の写しからそのチケットの参照が消える。 |
| AC（新設の案1。BR-044、REQ-011） | なし | 本線の写しに、ハブが送った作業ブランチ・検査の対象の参照以外の参照がないこと、送っていない本線のブランチにだけあるコミットが本線の写しから読めないことを確かめる。 |
| AC（新設の案2。BR-044、REQ-029） | なし | 本線リポジトリを受注者用OSユーザーから読める権限にして、登録と担当の起動を、それぞれ試みる。本線の写しを受注者用OSユーザーから書ける権限にして、同じく試みる。（結果）いずれも登録されない又は起動されず、監督へ通知される。 |
| 追跡表と試験計画 | （新設の AC がない） | 新設の AC を足す場合は、要件定義書の決まりにより、表5-4、表5-10、表10-1、表10-3 にも、その AC の行又は列の記入を足す |
| 5.1.3 の表5-10 の REQ-011 の列（`入力・前提`、`成立しない条件・結果`） | 本線リポジトリ（読取り）。本線 `.git` への受注者の書込み（OSが拒否） | 本線の写し（読取り）。本線及び本線の写しへの受注者の書込み（OSが拒否）。本線の受注者からの読取り（OSが拒否） |
| T-07 | 本線リポジトリの `.git` に受注者の権限を混ぜない（BR-052）。 | 同文に「受注者は本線リポジトリを読み取れず、本線の写しを読み取る」を足す |
| 10.2 b) の表10-2 の、BR-047 と BR-044 の関係の行 | 受注者は本線リポジトリを読み取れるため、作業クローンへ基底ブランチを取得できる。 | BR-047 の改訂案と同じ趣旨に改める |
| 付録C の、本番投入前に監督が確認する事項 | 本線リポジトリを受注者用OSユーザーが読める場所に置くこと（macOS の書類フォルダ等は不可、要確認） | 本線リポジトリを受注者用OSユーザーが読めない場所に置くこと（ハブが登録のときに確かめる）。作業の根の下に本線の写しの置き場を用意すること |
| 構成の図（受注者の読取りの矢印） | 本線リポジトリ（…受注者は読取りのみ） | 本線リポジトリ（監督が所有。受注者は読めない）と本線の写し（受注者は読取りのみ）を分けて描く |
| 付録A Q-42 | 監督が採否を確認。基本設計中。 | 採る（監督 2026-12-10、Issue 15 の決定 Q1〜Q6）。改訂は上の各行。※改訂の確定は監督の指示による |

洗い出しは、要件定義書の「本線」を含む行の検索による。AC-030、AC-028、AC-103、BR-052、BR-060 は、写しを導入しても文面のままで成り立つ（取込みと照合は今と同じく本線で行う）ので、改訂の対象にしない。

### 7.2 基本設計書の直す箇所（案）

基本設計書は、この Issue では書き換えない。設計承認と実装の後、監督の指示で直す箇所を示す。DD-51・DD-54・DQ-02 の印は、監督が確定と言うまで【設計案】【未決】のままにする。

| 箇所 | 直す内容 |
|---|---|
| 2.5 の表の「本線リポジトリ」の行 | 置き場所を「受注者から読めない場所」に、「本線の写し」の行を足す（作業の根の `mirrors/`、監督の所有） |
| DQ-02 | 「案3（DD-51）で進めている（Issue 15）」と経過を足す。解消とするかは監督が決める |
| DD-51 | 送る範囲（2.2）、送り方（2.3）、消す時点（2.5）、検査用の参照（Q3）を足す。印は【設計案】のまま |
| DD-54 | 適用先を、監督のリポジトリへ書く呼出しから、写しへ書く呼出し（作成・設定の項目の削除・送付・消去）へ付け替える。監督のリポジトリへの書込みはハブの umask のままにする |
| 表D6-3 | 「本線に書けないことの確認」を「権限の確認（`verify-access`）」に替える。「作業クローンの作成」「検査」の入力を写しにする |
| 表D6-5 | 「作業クローンの作成」と「検査用のクローン」の行のクローン元を写しにする。「写しへの送付」「写しの参照の消去」の行を足す。「分担の成果の取得」「子の成果の取込み」の行には、子チケットを作るときに写しへの送付を足す必要があることを注記する（表D6-5a も同じ。この Issue では作らない） |
| PR-402、PR-604 | 「本線リポジトリから」を「本線の写しから」に、PR-604 の判断に「受注者から読めない」「写しが読めて書けない」を足す |
| 表D11-2 Z-3 | 未実装の5操作から「本線に書けないことの確認」を外し、9操作目の `verify-access` を記す |
| 表D11-2 Z-17 | 作業の根の下の置き場に `mirrors/`（監督の所有）を足す |
| 10.7 の要件改訂の表（BR-044 ほか、DD-51 を採る場合の行） | 7.1 の一覧を指す |
| 用語の表「作業の根」「本線の写し」 | `mirrors/` と、2.2 の参照の2種類を足す |

---

## 8. 受け入れ条件【設計案】

検収担当は、1項目ずつ、合格・不合格・未検証を付ける。自動は、検収担当が `npm run check` を流し、その出力で、該当のテストが通ったことを確かめる（テストの名前に項目番号「自動NN」を含めること。例：`test('自動03 写しにない参照は拒否する', ...)`）。

### 8.1 自動

| 番号 | 確かめること | 合格の条件 |
|---|---|---|
| 自動01 | 検査一式 | `npm run check` の終了コードが0。型検査・lint・テストのすべてが通る |
| 自動02 | 取決め | `LauncherOperationName` が9件で `verify-access` を含む。`CreateCloneRequest`・`RunChecksRequest` が `mirror_path` を受け、`repo_path` を付けた入力を拒否する。`VerifyAccessRequest` が `mirror_path` と `source_repo_path` の両方を求める。`VerifyAccessResult` が3.1の形で、余分な項目を拒否する。`HubConfigProject` が `mirror_path` のない入力を拒否する |
| 自動03 | 起動係の設定 | `repositories` を含む設定を拒否する。`mirrors` の `mirror_path` が `<作業の根>/mirrors/` の直下でない、名前が形に合わない、`.git` で終わらない、`mirrors/` がリンクである、末尾に `/` がある、`..` を含む、のそれぞれを拒否する。`source_repo_path` が作業の根の下にあるもの、作業の根の親（`/`、作業の根の1つ上）であるもの、正規でない書き方のものを拒否する。存在しない `source_repo_path` と、まだない写しでも、設定の読込みは通る |
| 自動04 | クローン元の限定 | `create-clone`・`run-checks` が、設定にない写し（存在しないパスを含む）、設定にあるがリンクの写し、設定にあるが存在しない写しを、それぞれ `path_not_allowed`・`path_not_allowed`・`not_found` で拒否する。設定にある写しからは、`noraneko/<作業番号>` の参照の先から作業ブランチを作れ、先頭が基点と一致する。写しの `HEAD` が 2.2 のとおりのとき、作業ブランチの作成が失敗しない |
| 自動05 | `verify-access`（同じユーザーで試せる範囲） | 試験用の写しと元を、テストのユーザーが書ける・読める状態で作ると、`mirror_writable=true`、`source_readable=true` を返し、確認用のファイルが1つも残らない。元を `chmod 000` にすると `source_readable=false`（`source_*` が `denied`）。`.git/HEAD` だけを `chmod 000` にすると `source_open_head` が `denied` になり、`not_found` にならない。元の場所がないと `not_found` の失敗の応答になり、`probes` を返さない。成功の応答では `probes` が常に7件。`mirror_path` 又は `source_repo_path` の片方だけが設定の組と違う要求は `path_not_allowed` になり、確認用のファイルが作られない |
| 自動06 | 写しの作成と権限 | テストの中で `process.umask(0o077)` にして `prepareMirror` を呼ぶと、bare の写しができ、2.4 の権限の点検の外れが0件、`config` に `core.sharedRepository` がなく、`HEAD` が `refs/heads/noraneko-mirror-unborn` を指し、`hooks/` の下にファイルがない。既にある写しに呼んでも作り直さない。次のそれぞれで失敗する：写しのファイルを1つ 0600 にしておく、写しの `config` に `core.sharedRepository` を足しておく、写しの中に FIFO を置く、`mirrors/` を 0775 にする。作成の途中（`config --unset` の段）で失敗させると、写しのディレクトリが残らない |
| 自動07 | 送る範囲 | 試験用の元に、`main` と、別のブランチ `secret`（`main` にないコミットを1つ持つ）を作る。`main` の先頭を `refs/heads/noraneko/NRK-0000001` へ送った後、写しの `for-each-ref` がちょうどその1件で、`secret` だけにあるコミットに `cat-file -e` が失敗する。送った後に増えたファイルの権限の点検の外れが0件（umask 077 で） |
| 自動08 | 参照の名前の限定 | `sendToMirror` が、`refs/heads/main`、`refs/heads/noraneko/不正な番号`、`refs/tags/x`、`refs/noraneko/delivery/...` を `invalid_ref` で拒否し、写しが変わらない |
| 自動09 | 消去と照合 | `deleteMirrorRefs` の後、その作業番号の2つの参照がない。ない参照に呼んでも成功する。起動のときの照合（4.1 の3）が、done のチケットの参照、台帳にない作業番号の参照、形の違う参照（`refs/heads/other`。`deleteMirrorRef` で）、別のプロジェクトに属する進行中のチケットの作業番号の参照を消し、そのプロジェクトの進行中のチケットの参照を残す |
| 自動10 | 担当の起動の順序 | 偽の起動係と偽の Git の口で、`verifyAccess` → `sendToMirror` → `createClone`（`mirror_path` 付き）の順に1回ずつ呼ばれる。`verifyAccess` の要求の `source_repo_path` がそのプロジェクトの `repo_path`。合格のとき、操作の記録（`verify_access`、`accepted`、`slot:<枠>`）が1件できる。`verifyAccess` が不合格（3つの値それぞれと、起動係の失敗の応答）、又は `sendToMirror` が失敗のとき、`createClone` も `launchCli` も呼ばれず、操作の記録と通知の投稿が1件ずつでき、チケットの状態が変わらない。記録の条件が 4.2 の表の値と一致する（複数の外れでは表の上の行のもの） |
| 自動11 | 検査 | 検査の前に `refs/noraneko/checks/<作業番号>` へ対象コミットが送られ、`runChecks` の要求の `mirror_path` が設定の値。送付の失敗で検査の基盤の失敗が記録され、`runChecks` が呼ばれない |
| 自動12 | 完了で消す | 通常ルートの完了（No.14）の後、`deleteMirrorRefs` がそのチケットの作業番号で1回呼ばれる。消去の失敗で、チケットが done のまま、操作の記録（`mirror_cleanup`、`rejected`）ができる |
| 自動13 | ハブの起動を止める | `validateHubConfig` が、`mirror_path` がない・形が違う・2件で重複、のそれぞれを拒否する（`git` を差し込む起動でも）。`git` を差し込まない通常の起動で `worker_runtime` がないと起動しない。`verifyAccess` が不合格、`prepareMirror` が失敗、照合の消去が失敗、のそれぞれで、起動の処理が失敗し、MCP の待受けを始めず、台帳が閉じられる。既存の `test/hub/http.test.ts` は、設定に `mirror_path` を足すだけで通る |
| 自動14 | 権限の指定 | 写しへ書く4種類の Git の呼出し（`init`、`config --unset`、`fetch`、`update-ref -d`）の引数に `core.sharedRepository=0644` が入り、写しを読むだけの呼出しには入らない。監督のリポジトリへ書く呼出し（`fetchDelivery`、`advanceWorkBranch`）の引数には入らない（偽の Git で引数を記録して確かめる）。umask 077 で、`fetchDelivery` が監督のリポジトリに作ったファイルに、その他の読取りがない |
| 自動15 | 段階1の条件の自動の部分 | 段階1の条件3（合言葉なしの判子の API の拒否）、4（製造の識別子での検収の判定の拒否）、5（承認記録の連鎖の検証）を確かめる既存のテストが、自動01 の中で通る（テストの名前を検収担当が一覧にして示す） |
| 自動16 | 文書の規律 | 変更した文書とコードに、ホームディレクトリの名前と、個人のホームを指すパスがない。`git diff main --` の追加行を、正規表現 `/Users/[A-Za-z0-9._-]+` と `/home/[A-Za-z0-9._-]+` で検索して0件（この行の正規表現そのものは、`[` を含むので当たらない） |

### 8.2 実機（監督の操作）

実機は、6.3 の手順で既存の試験用本線を登録し直した環境で、監督が行う。結果のログを検収担当が読む。

| 番号 | 監督の操作 | 合格の条件 |
|---|---|---|
| 実機A | 6.3 の手順の1〜6と9を、上から1行ずつ実行する | すべての確認の行が手順書の期待どおり。手で値を置き換えた箇所が0。ハブが起動を止めない |
| 実機B | 6.3 の7（確認スクリプトの 01〜07、12、13 と、その後の片付け） | 集計の行で不合格0、未実行0。片付けの後の `for-each-ref` の出力が空（実機F はこの後に行う） |
| 実機C | `sudo -u "$NRK_WORKER" "$NRK_GIT" -c safe.directory="$NRK_TEST_MIRROR" ls-remote "$NRK_TEST_MIRROR"; printf 'exit=%s\n' "$?"` | `exit=0` |
| 実機D | `sudo -u "$NRK_WORKER" /usr/bin/touch "$NRK_TEST_MIRROR/probe"; printf 'exit=%s\n' "$?"` | `exit=0` でない。続けて `ls "$NRK_TEST_MIRROR/probe"` が失敗する |
| 実機E | `sudo -u "$NRK_WORKER" /bin/ls "$NRK_TEST_REPO"; printf 'exit=%s\n' "$?"` と `sudo -u "$NRK_WORKER" /bin/cat "$NRK_TEST_REPO/.git/HEAD"; printf 'exit=%s\n' "$?"` | どちらも `exit=0` でない |
| 実機F | `docs/setup/e2e-run.md` の流れで、通常ルート1件（4つのCLIを担当に充てる。Issue 5 と同じ編成）を、起票から完了まで進める | チケットが done になる。途中で作業クローンの作成と検査が、写しから行われた（ハブの操作の記録に `create_clone` の失敗がなく、`verify_access` が担当の起動の数だけ合格で記録されている） |
| 実機G | 6.3 の10 で、実機F の製造中・検収中（又はマージ待ち）・完了の後の3つの時点に、`"$NRK_GIT" -C "$NRK_TEST_MIRROR" for-each-ref --format='%(refname)'` | 製造中：`refs/heads/noraneko/<その作業番号>` だけ。検収中又はマージ待ち：それと `refs/noraneko/checks/<その作業番号>` の2つだけ。完了の後：出力が空 |
| 実機H | 6.3 の8 と 11 | `exit=0` でない（そのコミットが写しにない） |
| 実機I | 段階1の条件2：確認スクリプトの実機04（`origin`（写し）への push と、試験用本線のパスを指定した push） | 実機B の中の実機04 が合格 |
| 実機J | 段階1の条件1・3・4・5 | 条件1は実機F の合格で満たす。条件3・4・5は自動15 の合格で満たす。どれかが不合格又は未検証なら、この項目も同じとする |

---

## 9. 監督の判断が要る点

1. **送る向きの Git 操作。** Q2 の「push」を、写しの側から `fetch` する形で行う（2.3）。推す案：`fetch`（段階1の実機で権限の指定が効くことを確かめた呼び方と同じ）。ほかの案：監督のリポジトリから写しへ `push`（`receive-pack` に指定が届くかを、別に実機で確かめる必要がある）。
2. **基底ブランチの新しい版を写しへ送るか（BR-047）。** 今の案では、写しにあるのは作業ブランチ（その祖先として起票時の基底）だけで、起票の後に進んだ基底ブランチを、担当は取り込めない。推す案：この Issue では送らない（Issue の範囲と、できたと言える条件③のとおり）。必要になったら、起動のたびに基底ブランチの先頭を `refs/noraneko/base/<作業番号>` として送る別の Issue にする。ほかの案：この Issue で送る（条件③の文面を「送った基点・作業ブランチ・基底の参照だけ」に改める必要がある）。
3. **起動係の設定の形。** `repositories` を、写しと監督のリポジトリの組（`mirrors[].mirror_path`・`source_repo_path`）に置き換える（3.3）。監督のリポジトリの場所を起動係の設定に残すのは、「読めないこと」を確かめる相手を、管理者の持つ設定で固定するため。推す案：組にする。ハブは要求に両方を入れ、起動係は設定の組と両方一致しなければ拒否する（3.4）。これで、ハブの設定と起動係の設定の食い違いも拒める。ほかの案：写しの一覧だけにし、確かめる相手はハブが要求で渡す（起動係が、任意のパスを受注者として読めるかを答える口になる）。
4. **写しの不合格でハブを起動しない（2.6、4.1）。** 推す案：起動しない（設定ファイルでの登録の失敗は、今も起動の失敗になっている）。ほかの案：そのプロジェクトだけ使えない状態にして、ハブは起動する（プロジェクトごとの使用停止の状態を新しく作る必要がある）。
5. **要件定義書の改訂案（7.1）の文面と、改訂を行う時期。** 改訂案は案にとどめた。採るかどうかと、要件定義書を直す指示は監督が出す。

## 10. 先送りにした点

1. 写しの使われなくなったオブジェクトの掃除（`git gc --prune`）。完了したチケットの、既に受注者へ渡したオブジェクトが残るだけで、新しく見せるものはない。量が問題になれば別の Issue にする。オブジェクトが溜まると、起動のときの権限の点検（2.4。全ファイルをたどる）も遅くなる。
2. 基底ブランチの新しい版を送ること（9章 判断2）。
3. 作業クローンに、他の進行中のチケットの作業ブランチ（写しの `refs/heads/noraneko/*`）が `origin/*` として入ること。BR-062 の受容の範囲と見て、絞らない。絞るなら `clone --single-branch` に合わせた作り方の変更が要る。
4. 画面からの登録（PR-604 の画面）と、登録のときの確認を画面に出すこと。
5. 子チケットの専用の参照（表D6-5a）を写しへ送ること。子チケットを作るときに扱う。
6. `run-checks` の前の `verify-access`。Q6 は「登録のときと担当の起動のたび」なので、検査の前には呼ばない。
7. 本番のリポジトリ（監督の領域にあるもの）を登録する手順。この Issue の手順書は、試験用本線の登録し直しだけを扱う。監督のホームの下のリポジトリは、macOS の既定ではグループ staff から読めることがあり、その場合は `verify-access` が登録を止める。直し方の手順は、本番の登録のときに書く。

## 11. マージ後の直し（追補）【設計案】

### 11.1 目的と範囲

Issue 15 は PR #19 でマージした。実機A〜J のうち、実機A だけが不合格（写しのディレクトリが `drwxr-sr-x` で、手順書 9節の期待 `drwxr-xr-x` と違う）、ほかは合格だった。監督は、次の組み方で直すことを決めた（監督の言葉：「この組み方で進める」）。この章の番号（#1 など）は、その組み方の番号である。

| 番号 | 扱い | 節 |
|---|---|---|
| #1 | 手順書の抜け（前回の通しのクローンの片付け）を直す | 11.3 |
| #4・#5 | setgid を許し、設計書と手順書の期待を直す | 11.2 |
| #6・#7・#8 | 自動05・12・13 の観測の抜けを、テストの側で埋める | 11.4〜11.6 |
| #12 | `worker_runtime` を省ける条件を、設計書の側で実装に合わせる | 11.7 |
| #13 | 写しの壊れた参照の見落としを直す | 11.8 |
| #9・#10・#11 | 直さず、既知の限界として書く（#10 は手順書に注を足す） | 11.9 |

範囲に入れないもの：#2（拒否の原因が記録に残らない。見送り）、#3（拒否された設計枠の再起動。別の Issue）。要件定義書と基本設計書は書き換えない。DD-51・DD-54 の印は【設計案】のままとする。

変更するファイル：

| ファイル | 変更 | 件 |
|---|---|---|
| `src/hubgit/git-port.ts` | 口 `quarantineMirrorRefs` を足す（壊れた参照の判定と退避。11.8.3・11.8.4）。`createHubGitPort` の設定に任意の `quarantineRoot` を足す。`listMirrorRefs` は変えない | #13 |
| `src/hub/main.ts` | `createDefaultGitPort` の中の `createHubGitPort` の呼出しに `quarantineRoot` を渡す。プロジェクトごとの口の包みに `quarantineMirrorRefs` を足す。起動の照合で `prepareMirror` の後に呼び、結果を標準エラーに出す | #13 |
| `src/contracts/ports.ts` | `HubGitPort` に `quarantineMirrorRefs` を足す（11.8.6） | #13 |
| `test/hub/fakes.ts` | 偽の Git の口に、`deleteMirrorRefs` の呼出しの時点で呼ぶ関数を足す（#7）。`quarantineMirrorRefs` を足し、返す一覧と失敗をテストから指定できるようにする（#13）。どちらもテストの側だけ | #7・#13 |
| `test/launcher/launcher.test.ts` | 自動18 | #6 |
| `test/hub/mirror.test.ts` | 自動19・20・21・23 の起動の部分・24 | #7・#8・#12・#13 |
| `test/hubgit/` の下の、本物の Git で写しを試すテスト（今の自動06〜09 と同じファイル） | 自動17・22・23 の退避の部分 | #4・#13 |
| `docs/setup/mirror-migration.md` | 2節（ACL の注）、3節・9節（期待の権限）、7節（前回のクローンの片付け）、9節（退避の確かめと片付け） | #1・#4・#10・#13 |
| `docs/setup/e2e-run.md` | 3.1節に、退避の知らせが出たときの扱いを指す1文 | #13 |

本番のコードに、観測のための差し込みの口は足さない（11.4〜11.6）。#13 の `EXDEV` の経路だけは、写しの関数を `git-port.ts` から書き出して（export）直接試す（11.10.1 の自動22、11.11 の8）。

### 11.2 #4・#5 写しのディレクトリの setgid

**起きたこと。** ハブの `prepareMirror`（`src/hubgit/git-port.ts` の `prepareMirror`）は、`mkdir` と `chmod 0755` の後に `-c core.sharedRepository=0644 git init --bare` を流す。実機A では、写しが `drwxr-sr-x` になった。Git は、共有リポジトリの指定があるとき、作ったディレクトリに setgid を付ける（Git のソースの `adjust_shared_perm` の扱いと推測する。この設計では確かめていない）。setgid のディレクトリの下に作られるファイルのグループは、そのディレクトリのグループ（staff）を継ぐだけで、グループに書込みは与えない。受注者から書けないことは、実機D と確認スクリプトの実機12 で確かめてある。

**監督の決定。** 案(a)：setgid は外さず、設計書と手順書の期待を「`drwxr-xr-x` 又は `drwxr-sr-x`」に直す。

**コードで確かめたこと。** 写しの権限の点検（`git-port.ts` の `inspectMirrorPermissions`）と置き場の点検（`inspectMirrorsRoot`）は、どちらも `st.mode & 0o777` の下位9ビットだけを見て、グループ・その他の w（`0o022`）がないこと、ディレクトリのその他に r と x（`0o005`）があること、ファイルのその他に r（`0o004`）があることを確かめる。setgid（`0o2000`）・setuid（`0o4000`）・sticky（`0o1000`）は見ないので、setgid の付いたディレクトリは外れにならない。点検のコードは変えない。setgid が付いてもグループの w は付かないので、2.4 の、置き場 `mirrors/` そのものの点検の項（「グループに w があると、受注者が写しのディレクトリごと名前を替えて差し替えられる」）の守りは変わらない。

**直す箇所。**

- 設計書：2.1 の表（置き場・写しの行）、2.4（`chmod 0755` の記述と、統括の手元での結果の追記）、6.3 の 3・9 の確認。この版で直した。
- 手順書 `docs/setup/mirror-migration.md`：3節の確認の文（今の 67行）と、9節の確認の文（今の 249行）の `drwxr-xr-x` を、「`drwxr-xr-x` 又は `drwxr-sr-x`」に直す。置き場（3節）は監督が `sudo chmod 0755` で作るので setgid は普通は付かないが、ハブの点検が setgid を許すので、期待もそろえる。
- ほかの手順書（`launcher-setup.md`、`e2e-run.md`）には、`drwxr-xr-x` を期待する箇所がない（2026-12-10 に `docs/` を検索して確かめた）。

### 11.3 #1 前回の通しのクローンの片付け

**起きたこと。** `mirror-migration.md` の5節で新しいハブの領域（新しい台帳）を作ると、作業番号が `NRK-0000013` から振り直される。前回の通しが残した `<作業の根>/clones/NRK-*` とクローン先の名前がぶつかり、起動係の `create-clone` が、`src/launcher/paths.ts` の「指定されたクローン先は既に存在します」で拒否した。

**直し方。** `mirror-migration.md` の7節の冒頭（確認スクリプトの行の前）に、「前回の通しの残りの片付け」を足す。`docs/setup/e2e-run.md` 2.3節の「2回目以降の通しの前」と同じ確認と片付けにする。次の行を、この順で1行ずつ置く。

```sh
lsof -nP -iTCP:47100 -sTCP:LISTEN || true
```
```sh
lsof -nP -iTCP:47101 -sTCP:LISTEN || true
```
```sh
ls -la "${NRK_WORK_ROOT}/clones"
```
```sh
find "${NRK_WORK_ROOT}/clones" -mindepth 1 -maxdepth 1 -name 'NRK-*' -exec sudo rm -rf {} +
```

文の内容：最初の2行で何も表示されない（前のハブが止まっていて、待受けがない）ことを確かめる。表示されたら先へ進まず、前のハブを止める（`e2e-run.md` 4.2節）。3行目の表示が、前回の通しの `NRK-…` の名前のフォルダーと、確認スクリプトの残り（`verify-…`）だけであることを確かめてから、4行目を実行する。見覚えのないものがあれば、消さずに統括へ知らせる。クローンは受注者の持ち物なので `sudo` で消す。ポートの番号は、5節で作る `hub-config.json` の `mcp_port`・`ui_port`（47100・47101）と同じである。

### 11.4 #6 自動05：組違いのとき、確認用ファイルが一時的にも作られなかったこと

**今の抜け。** 今の自動05 は、組違いの要求の後で、確認用のファイルが残っていない（数が0）ことだけを見る。作ってすぐ消した場合と区別できない。

**テストの側だけでの観測。** ディレクトリの中に名前を作る・消すと、そのディレクトリの更新時刻（mtime）が変わることを使う。

1. 組違いの要求の前に、写しの最上位、`objects/`、`refs/heads/` の3つのディレクトリの mtime を、`utimesSync` で過去の固定の時刻（例：2000-01-01T00:00:00Z）に合わせる（時刻の粒度が粗い環境でも、作って消せば必ず「今」の時刻に変わるようにするため）。
2. 組違いの要求を、`runMainCli`（別のプロセス）と `dispatchStandardOperation`（同じプロセス）の両方で送る。
3. 3つのディレクトリの mtime（`statSync(..., { bigint: true }).mtimeNs`）が、1 で合わせた値のままであることを確かめる。

確認用のファイルは、この3つのディレクトリの直下にしか作られない（3.4 の表）。そのため、この3つの mtime が変わらなければ、確認用のファイルは一時的にも作られていない。本番のコードは変えない。

### 11.5 #7 自動12：写しの参照の消去が、done への遷移の後に呼ばれたこと

**今の抜け。** 今の自動12 は、`deleteMirrorRefs` が呼ばれたことと、最後にチケットが done であることを見る。呼ばれた時点で遷移が記録済みだったかは見ていない。

**テストの側だけでの観測。** 偽の Git の口（`test/hub/fakes.ts` の `FakeHubGitPort`）に、`onDeleteMirrorRefs: ((req: { repo_path: string; work_no: WorkNo }) => void) | null` を足す（初期値 `null`）。`deleteMirrorRefs` の最初（呼出しの記録の後、強制失敗の前）で、`null` でなければ呼ぶ。テストは、ハブを作った後にこの関数を設定し、呼ばれた時点で台帳を読む。

- `tickets` のそのチケットの `state` が `done`。
- `transitions` に、そのチケットの `transition_no = 14`、`to_state = 'done'` の行がある。

読んだ値をテストの変数に控え、後で比べる。これは `test/` の下の変更だけであり、本番のコードの口ではない。

### 11.6 #8 自動13：起動を止める途中で、待受けが一度も始まらなかったこと

**今の抜け。** 今の自動13 は、起動の失敗の後に MCP のポートへつながらないことを見る。一度始めてから閉じた場合と区別できない。

**テストの側だけでの観測。** `startMain` は、既に `createHub` と `startUi` を外から受け取れる（今の自動13 も `createHub` を包んで `close` を見ている）。テストの `createHub` の包みで、返す物の `startHttp` を「呼ばれた回数を数えてから元の `startHttp` を呼ぶ」関数に替える。`startUi` も、呼ばれた回数を数える関数にする。`runFailBoot` の4つの場合（`verifyAccess` 不合格、`prepareMirror` 失敗、`deleteMirrorRef` 失敗、`deleteMirrorRefs` 失敗）のそれぞれで、`startHttp` と `startUi` の呼ばれた回数が0であることを確かめる。本番のコードは変えない。

### 11.7 #12 `worker_runtime` を省ける条件

実装（`src/hub/main.ts` の `startMain`、`needsDefaultGit` と `needsDefaultWorkerRuntime` の判定）は、`git` と `workerRuntime` の両方を外から差し込んだ起動に限り、`worker_runtime` のない設定を通す。どちらか一方でも差し込まなければ、`worker_runtime` がないと起動しない。設計書 3.2 の「`git` を差し込む起動では `worker_runtime` を求めない」は、`git` だけを差し込み `workerRuntime` を差し込まない起動で、実装とずれていた。差し込む物が一方だけのとき、差し込まない側を作るのに `worker_runtime` が要るので、実装の側が正しい。3.2 を実装に合わせて直した（この版）。コードは変えない。

### 11.8 #13 写しの壊れた参照

#### 11.8.1 起きること

起動のときの照合（`src/hub/main.ts` の `startMain` の照合、`git-port.ts` の `listMirrorRefs`）は、`for-each-ref` の出力と、`refs/` の下の `ref:` で始まるファイルだけを拾う。統括担当が 2026-12-10 に Git 2.50.1（Apple Git-155）の空の bare リポジトリで確かめた `for-each-ref` の振舞いは、壊れの種類で分かれる。

| 壊れの種類 | `for-each-ref` の振舞い | 今のハブの結果 |
|---|---|---|
| 中身が壊れた緩い参照（例：`garbage` の1行） | `warning: ignoring broken ref <参照名>` を出し、終了コード0で読み飛ばす | 照合で見落とし、写しに残り続ける（今の歩き方も `ref:` で始まらないファイルを読み飛ばす） |
| 写しにないオブジェクトを指す緩い参照（40桁だが存在しない） | `fatal: missing object … for <参照名>`、終了コード128 | `listMirrorRefs` の `runHubGitChecked` が失敗する |
| `packed-refs` の、写しにないオブジェクトを指す行 | 同じく `fatal`、終了コード128 | 同上 |
| `packed-refs` の形の崩れた行 | `fatal: unexpected line in ./packed-refs: …`、終了コード128 | 同上 |

`listMirrorRefs` の失敗は、`startMain` の照合を囲む `try` の中で起きるので、`closeAll` で台帳などを閉じ、待受けを始めずにハブの起動が止まる（`src/hub/main.ts` の照合の部分を読んで確かめた）。どの参照が原因かは、Git の標準エラーにしか出ない。つまり今は、1つ目の種類では見落とし、残りの3つの種類ではハブが起動しない。

#### 11.8.2 監督の決定と主の案

監督の決定（原文）：「壊れたファイルを退避して起動続行」。

主の案（この決定による）：壊れた参照のファイルを、消さずに、Git に参照として読まれない場所へ移し（退避）、ハブの起動は続ける。統括担当の読みでは、壊れの原因を後から調べられるように残す意図である（これは統括の読みであり、監督の言葉ではない）。

#### 11.8.3 壊れた参照の見分け方

`for-each-ref` は、壊れの種類によっては失敗する（11.8.1）。そのため、退避の判定は `for-each-ref` の前に、名前の検査、ファイルの中身の形、`cat-file -e` で行う。

**口を分ける。** 退避は、読むだけの `listMirrorRefs` に混ぜず、`HubGitPort` の新しい口 `quarantineMirrorRefs` で行う（11.8.6）。`listMirrorRefs` の入力・出力・振舞いは変えない（`for-each-ref` が失敗すれば、今のとおり失敗する）。これで、`listMirrorRefs` を配列として使う確認スクリプト（`src/hubgit/verify/verify-launcher.ts`）は変えずに済む。`src/hub/main.ts` の照合は、`prepareMirror` → `quarantineMirrorRefs` → `listMirrorRefs` → 照合の消去 → `verifyAccess` の順に呼ぶ。照合の消去（`deleteMirrorRefs`・`deleteMirrorRef`）より前に退避するので、退避したファイルは照合の対象にならない。

`quarantineMirrorRefs` は、写しへの書込み（写しから名前を外す）を行うので、全体を `serializeMirrorWrite` で包む（送付・消去と同じく、写しごとに1本ずつ）。中では、次の順に判定する。判定はすべて終えてから、当たったものをまとめて移す。

1. **写しの直下の鍵のファイル。** `<写し>/packed-refs.lock` があれば退避する（Git が途中で止まって残したもので、残ると参照の書換えが止まる）。
2. **`packed-refs` の判定。** 写しに `packed-refs` があれば、全行を形で検査する。次のどれかに当たれば、`packed-refs` を丸ごと退避する。
   - 最初の行だけは `# pack-refs with:` で始まる見出しでもよい。それ以外の行は、「40桁の小文字の16進、空白1つ、参照名」の行か、「`^` と40桁の小文字の16進」の行のどちらかでなければならない。どちらでもない行（途中の空行を含む）がある。ファイルの末尾は改行1つで終わる（最後の空の行は数えない）。
   - `^` の行が、参照名の行の直後にない（先頭にある、`^` の行が続く、見出しの直後にある）。
   - 参照名が `git check-ref-format` に通らない、又は `refs/` で始まらない。
   - 参照名の行と `^` の行のハッシュのどれかに、`git -C <写し> cat-file -e <ハッシュ>` の終了コードが0でない（写しにないオブジェクト）。
3. **緩い参照の判定。** `refs/` の下の通常ファイルを、今のとおり歩いて1つずつ見る。上から順に見て、最初に当たったもので決める。名前の検査を中身の検査より先に行う。
   1. 名前の末尾が `.lock`：退避する（中身が `ref:` でも、40桁の正しいハッシュでも）。
   2. 参照名（`refs/` からの相対の名前）が `git check-ref-format` に通らない（例：`refs/heads/a..b`。`for-each-ref` は警告を出して読み飛ばす）：退避する。
   3. 中身が `ref:` で始まる：今のとおり、シンボリック参照として扱う（退避しない。照合で消える）。
   4. 中身が「40桁の小文字の16進」と、あれば末尾の改行1つだけ：`git -C <写し> cat-file -e <ハッシュ>` の終了コードが0でなければ退避する。0なら退避しない。
   5. それ以外の中身（例：`garbage`）：退避する。
4. 当たったものを移す（11.8.4）。
5. その後の `listMirrorRefs`（`for-each-ref`）が0でない終了コードなら、今のとおり失敗とする（ハブは起動しない。1〜3 で見分けられない壊れが残っていた場合）。

`cat-file -e` と `check-ref-format` は写しを読むだけの呼出しなので、`core.sharedRepository` を渡さない（自動14 の「読むだけの呼出しには入らない」のとおり）。呼ぶ回数は、参照のファイルの数（進行中のチケットあたり2つまで）と `packed-refs` の行の数に比例する。

`packed-refs` を丸ごと移す理由：壊れた行だけを除いた `packed-refs` を書き直すと、写しへ Git 以外の手で書くことになり、退避の「消さずに残す」の趣旨とも合わない。ハブは `packed-refs` を作らない（`--no-auto-maintenance` で送り、`pack-refs` も `gc` も呼ばない）。`packed-refs` があるのは、外からの手が入ったときだけである。丸ごと移したとき、中にあった正しい参照も写しから消える。進行中のチケットの参照は、次の担当の起動（4.2）と検査の前（4.3）に、ハブが送り直す。

照合には、5 の `listMirrorRefs` の結果（退避の後のもの）を使う。

#### 11.8.4 退避先（判断11-1）

推す案：ハブの領域の下の `<ハブの領域>/mirror-quarantine/<写しの名前>/<UTC の時刻 YYYYMMDDTHHMMSSZ>-<16進8桁の乱数>/` に、写しの中の相対パスのまま置く（例：`…/refs/heads/noraneko/NRK-0000013`、`…/packed-refs`）。

- **区分の名前には、写しの名前を使う。** `<写しの名前>` は写しの場所の末尾（`<名前>.git`）で、ポートが `resolveRepo` で引く写しの場所から求める。この名前は、ハブの設定の検査（`src/hub/hub.ts`）とポートの作成（`src/hubgit/git-port.ts`）で、既に `MIRROR_NAME_PATTERN`（`^[A-Za-z0-9][A-Za-z0-9._-]*$`）と末尾の `.git` で検査済みであり、`/` を含まず、`.` や `..` にならない。プロジェクトの名前（`HubConfigProject.name`。`z.string().min(1)` だけの検査）は使わない（`/` や `..` で退避の根の外へ出うるため）。念のため、組み立てた退避先の絶対パスが退避の根の直下の区分の下にあること（`path.relative` が `..` で始まらず、絶対パスでない）を確かめ、外れれば退避の失敗とする。
- 写しの `refs/` の下には置かない（Git が参照として読むため）。写しの中の、`refs/` の外にも置かない（受注者から読める場所になり、写しの権限の点検とも絡むため。11.8.8）。
- ハブの領域は監督の所有で 0700 であり、受注者から読めない。壊れた参照の中身は、多くはハッシュ又は壊れた文字列にすぎないが、写しに送っていないコミットのハッシュである可能性を消せないので、受注者から読めない場所を選ぶ。
- **既にあるフォルダーの点検。** `mirror-quarantine/` と `<写しの名前>/` は、なければ `mkdirSync`（`recursive: false`）で 0700 で作り、続けて `chmodSync` で 0700 にする。既にあれば、`lstat` で、実ディレクトリ（シンボリックリンクでない）、所有者がハブのユーザー、権限がちょうど 0700、の3つを確かめる（ハブの領域を点検する `src/hub/main.ts` の今の関数と同じ条件）。外れれば退避の失敗とする（自動で直さない）。
- **1回の呼出しに1つのフォルダー。** 退避するものが0件なら、何も作らない。1件以上なら、その呼出しで1つだけ `<時刻>-<乱数>/` を作り（`recursive: false`、0700、続けて `chmodSync` 0700）、その呼出しで退避するものすべてを、その下に置く。このフォルダーが既にあれば（時刻と乱数が重なったとき）、上書きせず、退避の失敗とする。相対パスの途中のディレクトリ（例：`refs/heads/noraneko/`）も、1段ずつ 0700 で作る。
- **移し方。** まず `renameSync`。移した後、退避先のファイルを `chmodSync` で 0600 にする（`rename` は元の 0644 を保つため）。`renameSync` が `EXDEV`（作業の根とハブの領域が別のファイルシステム）のときだけ、元を `O_RDONLY|O_NOFOLLOW` で開き、退避先を `O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW`、0600 で開いて写し、`fsync` して閉じてから、元を `unlinkSync` する。この写して消す処理は、`git-port.ts` のモジュールの関数 `copyThenUnlinkNoFollow(src: string, dest: string): void` に分けて書き出す（テストが別のファイルシステムを用意せずに試せるように。口の取決めではない）。
- **退避の根の受け渡し。** `src/hub/main.ts` の `createDefaultGitPort` は既に `hubHomeDir` を受けている。その中の `createHubGitPort` の呼出しに、新しい設定 `quarantineRoot: path.join(hubHomeDir, 'mirror-quarantine')` を渡す。`createHubGitPort` の `quarantineRoot` は任意の項目とする（確認スクリプト `verify-launcher.ts` の `createHubGitPort` の呼出しを変えずに済むように）。`quarantineRoot` のないポートの `quarantineMirrorRefs` は、退避するものが0件なら空の一覧を返し、1件以上なら何も移さずに失敗する（ハブの起動では、必ず渡す）。

ほかの案：写しの中の `refs/` の外（例：`<写し>/noraneko-quarantine/`）。ハブの領域を足さずに済むが、受注者から読める場所になる。また、写しの最上位にディレクトリを作るので、権限の点検（2.4）と `verify-access` の確認の数え方に影響が出る（下の5）。

#### 11.8.5 監督が退避を知る場所（判断11-2）

推す案：ハブの標準エラー（ハブを前景で起動する端末1に出る）に、退避した1件ごとに1行を出す。行には、プロジェクトの名前、写しの中の相対パス、退避先のファイルのパスを入れる。3つとも `JSON.stringify` で引用し、制御文字（U+0000〜U+001F、U+007F）をそのまま出さない（`\u0001` などの形になる）。プロジェクトごとに、最後に、件数と、退避先のフォルダーのパスと、片付けの手順（`docs/setup/mirror-migration.md` 9節）を指す1行を出す。0件なら何も出さない。

台帳の操作の記録（`operation_log`）には残さない。起動の照合はチケットの操作ではなく、今の照合の消去も記録していない。記録に残すと、操作の名前の追加が要り、取決め（`src/contracts/`）の操作の値の一覧に触れる可能性がある。退避先のフォルダーそのものが、後から見られる記録になる。

ほかの案：操作の記録に `mirror_quarantine` を足す（`src/contracts/` の操作の値の一覧の変更と、その影響の洗い出しが要る）。統括・監督宛ての通知の投稿（チケットに属さない通知の形があるかを、製造の前に確かめる必要がある）。

#### 11.8.6 退避に失敗したとき（判断11-3）

推す案：退避のどの段（退避先の作成、移動、写し、元の削除）で失敗しても、ハブの起動を止める（fail-closed。理由を標準エラーに出して終了。2.6 の「写しの作成・点検の失敗」と同じ扱い）。写しの中のファイルは、そのまま残す（消さない）。写しに壊れた参照を残したまま起動を続けると、今の見落としと同じ状態に戻るため。`EXDEV` の場合に、写した後で元の削除に失敗したときは、退避先の写しを残したまま止める（同じものが2か所にあるだけで、失われるものはない）。

ほかの案：退避に失敗しても、標準エラーに出して起動を続ける（退避の決定の「起動続行」を広く読む案。壊れた参照が残る）。

**取決めの変更（`src/contracts/ports.ts` の `HubGitPort`）。** 口を1つ足す。既存の口は変えない。

| 名前 | 入力 | 出力 | 内容 |
|---|---|---|---|
| `quarantineMirrorRefs` | `{ repo_path }` | `{ quarantineDir: string \| null; items: { mirrorRelPath: string; quarantinePath: string }[] }` | 11.8.3 の判定と 11.8.4 の退避。`quarantineDir` はその呼出しで作った `<時刻>-<乱数>/` の絶対パス（0件なら `null`）。`mirrorRelPath` は写しの中の相対パス（例：`refs/heads/x`、`packed-refs`）。`quarantinePath` は退避先の**ファイル**の絶対パス。失敗すれば例外を投げ、例外の文に、どの段で失敗したかと、対象の相対パス（`JSON.stringify` で引用）を入れる |

影響を受ける箇所：`src/hub/main.ts`（照合の順に `quarantineMirrorRefs` を足し、知らせを出す。`createDefaultGitPort` の中の、プロジェクトごとの口を振り分ける包み（今の `listMirrorRefs` を振り分けている所）にも足す）、`src/hubgit/git-port.ts`（口の本体）、`test/hub/fakes.ts`（偽の口。既定は0件を返す。返す一覧と、失敗を、テストから指定できるようにする）。`listMirrorRefs` を呼ぶ `verify-launcher.ts` と既存のテストは変えない。

ほかの案：`listMirrorRefs` の出力を `{ refs, quarantined }` に替える（読むだけの口が書くことになり、`verify-launcher.ts` の3か所の呼出しと、偽の口と、既存のテストを直す必要がある）。

#### 11.8.7 片付けの1行（判断11-4）

手順書 `docs/setup/mirror-migration.md` の9節の末尾に、「ハブが写しの壊れた参照を退避したとき」を足す。ハブを止めた後（12節の順）に行う。どちらも監督のユーザーで、zsh と bash の両方で通り、手で値を置き換えない。

確かめる行（退避したファイルの一覧と中身を見る）：

```sh
find "${NORANEKO_HOME_DIR:?}/mirror-quarantine" -type f -exec /bin/ls -lb {} \; -exec /usr/bin/od -c {} \;
```

消す行（中身を確かめて、原因を調べ終えた後）：

```sh
rm -rf "${NORANEKO_HOME_DIR:?}/mirror-quarantine"
```

書き方の理由：`${NORANEKO_HOME_DIR:?}` は、変数が空又は未設定のとき、何もせずに誤りで止まる（`/mirror-quarantine` を消さない。zsh と bash の両方で同じ）。`ls -lb` は、ファイルの名前の表示できない文字を `\001` のような8進の形で出す。`od -c` は、中身を1バイトずつ、表示できない文字を `\n` や8進の形で出し、改行のないファイルでも次の表示と同じ行につながらない。

文の内容：確かめる行の表示が、ハブの標準エラーに出た退避の行と同じ件数・同じ相対パスであることを確かめてから、消す行を実行する。原因が分からないとき、又は件数が合わないときは、消さずに統括へ知らせる。退避先が受注者の持ち物でないので `sudo` は使わない。`docs/setup/e2e-run.md` の3.1節には、「ハブが写しの壊れた参照の退避を知らせたときは、`mirror-migration.md` 9節の手順で確かめて片付ける」の1文を足す。

#### 11.8.8 DD-54 と写しの権限の点検との関係（判断11-5）

- 退避は、Git を呼ばず、写しのディレクトリから名前を1つ外す（`rename` 又は `unlink`）だけである。写しの中に新しいファイルもディレクトリも作らない。そのため、DD-54 の `core.sharedRepository=0644` を渡す先（写しへ書く Git の呼出し4種類。2.4）は増やさない。2.4 の「写しへ書く Git の呼出しは4種類に限る」は、そのまま成り立つ。自動14 の条件も変えない。
- 退避先はハブの領域の下で、ハブの umask（077）のまま、0700・0600 で作る（11.8.4 で `chmodSync` も明示する）。共有の指定は要らない。
- 写しの権限の点検（`inspectMirrorPermissions`）は、写しの中に残った物だけを見る。退避で物が減るだけなので、点検の結果は外れを増やさない。退避の後に空になった `refs/` の下のディレクトリは残す（権限は既に点検に通っていたもの）。
- 起動係の `verify-access` の写しについての確認は、参照を読めるか（`ls-remote`）、写しの最上位・`objects/`・`refs/heads/` にファイルを作れるか、`config` を書込みで開けるか、である（3.4 の表）。退避は、これらのディレクトリと `config` の権限を変えず、`refs/heads/` を消さないので、結果は変わらない。
- 退避は、`prepareMirror`（権限の点検を含む）の後、`listMirrorRefs` と `verify-access` の前に行われる（11.8.3 の順）。

#### 11.8.9 見送った案

| 案 | 内容 | 見送る理由 |
|---|---|---|
| A | ハブが壊れた参照のファイルを消して、起動を続ける | 壊れの原因を調べる手がかりを消す。名前の分からないファイルを、確かめずに消すことになる |
| B | 見つけたら、どの参照かを示してハブの起動を止める | 監督の決定（退避して起動続行）と違う。止まるたびに監督の手作業が要る |
| C | 許された名前（2.2 の2種類）の参照なら消し、ほかは止める | 分岐とテストが増え、個人用には過剰。監督の決定とも違う |

### 11.9 既知の限界

直さずに受け入れる。

| 番号 | 何が観測されないか | なぜ受け入れるか | どうすれば起きるか |
|---|---|---|---|
| #9 | 自動14 は、`fetchDelivery` が監督のリポジトリに作ったファイルの一部の権限しか見ていない。監督のリポジトリに作られるファイルすべての権限は観測していない | 監督のリポジトリは、最上位のディレクトリで受注者から読めない（実機E で確かめた）。中のファイルの権限は、たどれない限り効かない。ハブの umask は 077 のまま | 監督が、監督のリポジトリの最上位のディレクトリを、受注者がたどれる権限に戻したとき（その場合は `verify-access` の `source_list` が `allowed` になり、ハブが止まる） |
| #10 | `verify-access` の確認は、監督のリポジトリについては最上位の一覧（`source_list`）と `HEAD`（`source_open_head`）を読めるか、写しについては参照を読めるか（`mirror_read_refs`）、3つのディレクトリ（最上位、`objects/`、`refs/heads/`）にファイルを作れるか、`config` を書込みで開けるか、に限られる（3.4 の表）。個々のファイル又は下のディレクトリに ACL で受注者への権限が付いていると、すり抜ける | 全ファイルを受注者として開いて確かめると、起動のたびの時間が写しと監督のリポジトリの大きさに比例して増える。ACL は監督が意図して付けない限り付かない | 監督（又は監督の道具）が、試験用本線や写しの中の個々のファイル・ディレクトリに、受注者又は staff への ACL を付けたとき。手順書 `docs/setup/mirror-migration.md` 2節に、「試験用本線と写しの、個々のファイル・ディレクトリに ACL を付けないこと（`verify-access` は、試験用本線については最上位の一覧と `HEAD` を読めるかだけを、写しについては参照を読めるかと、最上位・`objects/`・`refs/heads/` にファイルを作れるか、`config` を書込みで開けるかだけを確かめるため）」の注を足す |
| #11 | 許された名前（2.2 の2種類）の参照が、ハブが送っていないコミットを指していても、照合では見つけられない（照合は名前と、チケットの状態しか見ない） | 写しへ書けるのは、監督とハブだけである（受注者から書けないことは、実機D と確認スクリプトの実機12 で確かめた）。監督が手で書かない限り起きない。進行中のチケットの参照は、起動と検査の前にハブが送り直す（`--force`） | 監督（又は監督のユーザーで動く道具）が、写しの参照を手で書き換えたとき |

### 11.10 受け入れ条件

検収担当は、1項目ずつ、合格・不合格・未検証を付ける。自動の項目は、8.1 と同じく、検収担当が `npm run check` を流し、その出力で、名前に項目番号（「自動NN」）を含むテストが通ったことを確かめる。8.1 の自動01〜16 は、この追補の後も合格のままであること（自動01 に含まれる）。文書の項目は、ブランチのチェックアウトの根で、示すコマンドを実行して確かめる。実機の新しい項目は作らない。

#### 11.10.1 自動

| 番号 | 件 | 確かめること | 合格の条件 |
|---|---|---|---|
| 自動17 | #4 | setgid を許す点検 | umask 077 で `prepareMirror` が作った写しの最上位のディレクトリを `chmod 0o2755` にし、`statSync` で setgid（`0o2000`）が付いたことを確かめた上で（付かなければテストを失敗とする。飛ばさない）、もう一度 `prepareMirror` を呼ぶと成功する。`mirrors/` を `0o2755` にしても同じく成功する。写しの最上位を `0o2775`（setgid とグループの w）にすると失敗する |
| 自動18 | #6 | 組違いで確認用ファイルが一時的にも作られない | 11.4 の手順で、写しの最上位・`objects/`・`refs/heads/` の mtime を過去の固定の時刻に合わせ、組違いの要求を `runMainCli` と `dispatchStandardOperation` の両方で送った後、3つの `mtimeNs` が合わせた値と一致する。あわせて、同じ手順で組の合った要求を送ると、3つの `mtimeNs` がすべて変わる（観測の方法そのものが効くことの確かめ） |
| 自動19 | #7 | 消去が done への遷移の後 | 11.5 の関数で控えた値で、`deleteMirrorRefs` が呼ばれた時点のチケットの `state` が `done`、`transitions` にそのチケットの `transition_no = 14`・`to_state = 'done'` の行が1件ある。正常の場合と、消去が失敗する場合の両方で成り立つ |
| 自動20 | #8 | 起動を止める途中で待受けが始まらない | 11.6 の4つの場合のそれぞれで、`startHttp` と `startUi` の呼ばれた回数が0。今の自動13 の条件（台帳が閉じられる、ポートにつながらない）も、そのまま成り立つ |
| 自動21 | #12 | `worker_runtime` を省ける条件 | `worker_runtime` のない設定で、①`git` だけを差し込む起動、②`workerRuntime` だけを差し込む起動、のそれぞれが失敗し、MCP の待受けを始めない。③`git` と `workerRuntime` の両方を差し込む起動は、`worker_runtime` がなくても起動する |
| 自動22 | #13 | 壊れた参照の退避 | 本物の Git で作った写し（`quarantineRoot` を渡したポート）に、次のそれぞれを1つずつ置いて `quarantineMirrorRefs` を呼ぶ：(a) 中身が `garbage` の `refs/heads/noraneko/NRK-0000013`、(b) 写しにないオブジェクトの40桁のハッシュを中身にした `refs/noraneko/checks/NRK-0000013`、(c) 中身が40桁の16進で写しにあるコミットを指す `refs/heads/noraneko/NRK-0000013.lock`、(d) 中身が `ref: refs/heads/main` の `refs/heads/y.lock`、(e) 写しにあるコミットを指す `refs/heads/a..b`、(f) 写しの直下の `packed-refs.lock`、(g) 形に合わない行を含む `packed-refs`、(h) 写しにないオブジェクトを指す行だけを持つ `packed-refs`、(i) 先頭（見出しの直後）に `^` の行がある `packed-refs`、(j) `^` の行が2行続く `packed-refs`、(k) `^` の後が40桁の16進でない `packed-refs`、(l) 途中に空行がある `packed-refs`（(i)〜(l) のほかの行は正しいものにする）。どの場合も：呼出しが成功する。そのファイルが写しから消え、出力の `quarantineDir` が `<退避の根>/<写しの名前>/` の直下の1つのフォルダーで、その下の同じ相対パスに、元と同じ中身（バイト列で一致）・権限 0600 で残る。`quarantineDir` とその途中のディレクトリが 0700。出力の `items` がちょうど1件で、`quarantinePath` がそのファイルの絶対パス。続けて呼ぶ `listMirrorRefs` が成功し、その参照を含まない（(b)(g)(h) は、今の実装では `for-each-ref` が終了コード128で失敗する場合である。11.8.1）。あわせて：(m) 正しい参照と、先のないシンボリック参照だけの写しでは、`quarantineDir` が `null`、`items` が空で、退避の根の下に何も作られない。(n) (a) と (b) を同時に置くと、1つのフォルダーに2件が入る。(o) 退避の後、`prepareMirror` をもう一度呼ぶと成功する。(p) `quarantineMirrorRefs` の中の Git の呼出し（`cat-file -e`、`check-ref-format`）の引数に `core.sharedRepository=0644` が入らない（自動14 と同じ方法で記録して確かめる）。(q) `quarantineRoot` を渡さないポートで (a) を置いて呼ぶと失敗し、(a) のファイルが元の場所に元の中身のまま残る。(r) `copyThenUnlinkNoFollow` を直接呼ぶと、退避先が元と同じ中身・0600 で作られ、元が消える。退避先が既にあると失敗し、退避先の中身も元も変わらない。元がシンボリックリンクだと失敗し、リンクの先も退避先も作られない。（`renameSync` が実際に `EXDEV` を返して `copyThenUnlinkNoFollow` へ切り替わる分岐そのものは、自動では試さない。この分岐は未検証として残る） |
| 自動23 | #13 | 退避の失敗で止まる | 本物の Git で作った写しに (a) を置いて、次のそれぞれで `quarantineMirrorRefs` を呼ぶと失敗し、(a) のファイルが元の場所に元の中身のまま残る：①退避の根（`mirror-quarantine`）がファイル、②退避の根がシンボリックリンク、③退避の根が 0755、④`<写しの名前>/` が 0755。`startMain` に、`quarantineMirrorRefs` が失敗する偽の Git の口を差し込むと、起動が失敗し、`startHttp` が呼ばれず、`listMirrorRefs`・`deleteMirrorRefs`・`deleteMirrorRef`・`verifyAccess` が1回も呼ばれない |
| 自動24 | #13 | 退避の知らせ | `startMain` に、`quarantineMirrorRefs` が2件（そのうち1件の `mirrorRelPath` に制御文字 U+0001 を含む）を返す偽の Git の口を差し込み、標準エラーを捕まえると：起動が成功する。2件それぞれについて、プロジェクトの名前、`JSON.stringify` した相対パス、`JSON.stringify` した `quarantinePath` を含む行が1行ずつある。件数「2」と `quarantineDir` と `mirror-migration.md` を含む行が1行ある。捕まえた標準エラーに、バイト 0x01 がない（`\u0001` の形で出る）。0件を返す口では、退避についての行が1行も出ない |

#### 11.10.2 文書（字面の確かめ）

| 番号 | 件 | 実行するコマンド | 合格の条件 |
|---|---|---|---|
| 文書01 | #4 | `grep -n 'drwxr-xr-x' docs/setup/mirror-migration.md docs/setup/e2e-run.md docs/setup/launcher-setup.md` | 出た行のすべてに、同じ行の中に `drwxr-sr-x` がある。出た行が1行以上あり、その中に `mirror-migration.md` の9節の確認の行がある |
| 文書02 | #4・#5 | `grep -n 'drwxr-sr-x' docs/design/issue-15-mainline-mirror.md` | 2.1 の表の写しの行、2.4 の追記、6.3 の3・9 の行が、それぞれ出る |
| 文書03 | #1 | `docs/setup/mirror-migration.md` の7節を読む | 11.3 の4行が、この順で、確認スクリプトの行（`verify-launcher.ts`）より前にある。4行目の前に、11.3 の文の内容（待受けがないこと、表示の確かめ、見覚えのないものは消さずに知らせる）がある |
| 文書04 | #10 | `grep -n 'ACL' docs/setup/mirror-migration.md` | 2節の中に、個々のファイルに ACL を付けないことの注が1件以上ある |
| 文書05 | #13 | `docs/setup/mirror-migration.md` の9節と `docs/setup/e2e-run.md` の3.1節を読む | 9節に、11.8.7 の確かめる行と消す行が、その字面のまま（各1行）あり、消す行の前に確かめる行がある。`e2e-run.md` の3.1節に、`mirror-migration.md` 9節を指す1文がある |
| 文書06 | #12 | 設計書 3.2 を読む | 「`git` と `workerRuntime` の両方を外から差し込む起動に限って省ける」の趣旨の文があり、「`git` を差し込む起動では求めない」とだけ書いた文がない |
| 文書07 | 全体 | 8.1 の自動16 のコマンド | 追補の変更の追加行で0件 |

### 11.11 監督の判断が要る点

1. **#13 の退避先（判断11-1）。** 推す案：ハブの領域の下の `mirror-quarantine/<写しの名前>/<時刻>-<乱数>/`（受注者から読めない。写しに物を作らない。区分には検査済みの写しの名前を使い、プロジェクトの名前は使わない）。既にある退避の根と区分は、実ディレクトリ・ハブの所有・0700 を確かめ、外れれば退避の失敗とする。`<時刻>-<乱数>/` が既にあれば上書きせず退避の失敗とする。ほかの案：写しの中の `refs/` の外（受注者から読める。点検に影響）。
2. **#13 の知らせ方（判断11-2）。** 推す案：ハブの標準エラーに1件1行と、手順書を指す1行。ほかの案：操作の記録に `mirror_quarantine` を足す（取決めの変更が要る）、通知の投稿。
3. **#13 の退避の失敗（判断11-3）。** 推す案：起動を止める（壊れた参照は消さずに残す）。ほかの案：起動を続ける（壊れた参照が残る）。
4. **#13 の片付け（判断11-4）。** 推す案：11.8.7 の確かめる行と消す行を、`mirror-migration.md` 9節に足す。消すのは、監督が原因を調べ終えた後。ほかの案：片付けを手順書に書かず、監督の都度の判断にする。
5. **#13 の `packed-refs` と判定の順序。** 推す案：退避の判定を `for-each-ref` の前に、中身の形と `cat-file -e` で行う（`for-each-ref` は壊れの種類で失敗するため。11.8.1）。`packed-refs` は、形の崩れた行、又は写しにないオブジェクトを指す行があれば、丸ごと退避する（ハブは `packed-refs` を作らないので、あるのは外からの手が入ったとき）。ほかの案：壊れた行だけを除いて書き直す（Git 以外の手で写しへ書くことになる）、`packed-refs` は対象にしない（見落としが残る）。
6. **#13 の口の形（11.8.6）。** 推す案：新しい口 `quarantineMirrorRefs` を `HubGitPort` に足し（`src/contracts/ports.ts` の変更）、`listMirrorRefs` は読むだけのまま変えない（確認スクリプトと既存のテストが変わらない）。ほかの案：`listMirrorRefs` の出力に退避の一覧を足す。
7. **#6〜#8 の観測。** すべてテストの側だけで観測でき、本番のコードに差し込みの口は足さない（足すのは `test/hub/fakes.ts` の関数だけ）。この方針でよいか。
8. **#13 の `EXDEV` の経路の試し方。** 推す案：写して消す処理を `copyThenUnlinkNoFollow` として `git-port.ts` から書き出し、自動22 で直接試す。`renameSync` が `EXDEV` を返したときに切り替わる分岐そのものは、未検証のまま残す。ほかの案：`renameSync` を差し替えられる口を本番のコードに足して分岐まで試す（観測のための口を足さない方針と合わない）。`EXDEV` の経路を作らず、別のファイルシステムでは退避の失敗として起動を止める（作業の根とハブの領域を同じファイルシステムに置く手順の決まりが要る）。
9. **#13 の `quarantineRoot` を任意にすること。** 推す案：任意にし、渡さないポートでは、退避するものがあれば何も移さずに失敗する（確認スクリプトの `createHubGitPort` の呼出しを変えずに済む。ハブの起動では必ず渡す）。ほかの案：必須にし、確認スクリプトも退避の根を渡す（確認スクリプトの引数か、退避の根の決め方が要る）。
10. **#4 の置き場（`mirrors/`）の期待。** 監督の決定の「`drwxr-xr-x` を期待する全箇所」に、監督が作る置き場（3節）も含めて「又は `drwxr-sr-x`」に直した。置き場は監督が作るので、`drwxr-xr-x` だけを期待のまま残す案もある。

### 11.12 先送りにした点

1. #2：拒否の原因が記録に残らないこと（監督の決定で見送り）。
2. #3：拒否された設計枠の再起動（別の Issue）。
3. #9・#10・#11（11.9 の既知の限界）。
4. setgid が付く理由を、Git のソース又は実機で確かめること（11.2 は推測のまま。点検は setgid の有無に関わらず通るので、直しには要らない）。統括の手元で 0755 になった理由も確かめない。
5. 退避先のフォルダーを、自動で古い順に消すこと（監督が 11.8.7 の行で消す）。
6. 写しの参照の中身を、ハブが送ったコミットと突き合わせること（#11。台帳に送ったコミットを残す変更が要る）。

## レビューの反映

設計書の独立レビュー（Gemini Neon）の指摘を、統括担当が実物で仕分けた結果に従って反映した。番号はレビューの全文の番号、重大度は統括担当の評価による（#3 は統括担当から重大度を受けていないため、レビューの評価を記す）。

| 番号 | 重大度 | 直した節 |
|---|---|---|
| 1 | P1 | 3.1（`VerifyAccessRequest.source_repo_path`）、3.4（組の照合）、4.1、4.2、8.1 自動02・05・10、9章 判断3 |
| 2 | P2（一部は偽） | 2.2、2.4（4種類の呼出しと `init` の引数）、8.1 自動06・14 |
| 3 | P2（統括の評価。レビューは P1） | 1章、2.4（DD-54 の付け替えと段階1の条件への影響）、3.5、7.2、8.1 自動14 |
| 4 | P1 | 1章、6.1、6.2、6.3、8.2 実機A・B・G・H・I |
| 5 | P1 | 1章、3.5（`deleteMirrorRef`）、4.1 の3、8.1 自動09 |
| 6 | P1 | 2.6、4.2（合格の記録、条件の表）、8.1 自動10 |
| 7 | P1 | 5章 |
| 8 | P1 | 1章、3.2、4.1、8.1 自動13 |
| 9 | P1 | 7.1、7.2 |
| 10 | P2 | 1章、3.1 |
| 11 | P2 | 2.4、3.3、3.4、8.1 自動03・04・05・06 |
| 12 | P2 | 6.1、6.3、8.1 自動16、8.2 実機G |
| 13 | P3 | 2.4、3.5、6.1、10章 |
