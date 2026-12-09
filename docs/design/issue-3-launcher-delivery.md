# Issue 3 設計書　起動係、4CLIの起動、納品の取込み、検査

版0.1　2026-12-09　状態【設計案・監督の承認前】

## 0. 位置づけとヒアリング

通常ルートと差し戻し1回を通すため、受注者のユーザーで動く起動係と、監督のユーザーで動くハブ側の Git・検査ログ処理を作る。本書で提案する取決めは承認後も【設計案】とする。節・表・処理番号は、出典を付けたものを除き基本設計書の番号とする。

参照：[最初に作る範囲](first-build-scope-0.1.md)、[Issue 1 設計書](issue-1-contracts-scaffold.md)、[基本設計書](noraneko-basic-design-0.1.md)、[GitHub Issue 3](https://github.com/BlueKurage119/noraneko-worker/issues/3)

| 番号 | 監督の決定 |
|---|---|
| Q1 | 起動係の8操作（`create-clone`、`write-file`、`launch-cli`、`clone-status`、`make-delivery-commit`、`run-checks`、`kill-process-group`、`verify-instructions`）を作る。 |
| Q2 | claude、codex、copilot、agy の実行ファイルの絶対パスと許す引数の形は起動係の設定に置く。自動テストは偽のCLI、4CLIの実機起動は監督の手順で確かめる。 |
| Q3 | 別ユーザーでしか確かめられない条件の確認スクリプトを製造で用意する。検収担当は監督が貼ったログで判定する。ログがなければ未検証とする。 |
| Q4 | 設置手順は `docs/setup/launcher-setup.md` に製造で書く。本書の5節で目次と必須項目を定める。 |
| Q5 | `package.json` は現行のまま、追加の実装では zod と Node 組込みだけを使う。対象は `src/launcher/`、`src/hubgit/`、`test/launcher/`、`test/hubgit/`、`docs/` の Issue 3 の分とする。 |

| 食い違い | この Issue の扱い |
|---|---|
| 範囲書 2・6 と Issue 本文の「6操作」、基本設計書 表D6-3 のより広い操作一覧 | Q1 と Issue 1 H1 の8操作を実装する。書出しと指示照合を含め、別の作り直し・破棄・問合せ・権限確認の操作は対象外とする。権限確認は監督の手順に含める。 |
| 基本設計書 6.6 の指示・設定の広範な照合と不一致時の一時停止 | 範囲書 3 と Issue 1 の 6.6 に従い、照合は `AGENTS.md` だけとする。不一致時の起動拒否・予約取消し・記録・通知を Issue 2 へ渡す。 |
| 基本設計書 表D6-3 の生の出力、APIキー、PR-401・405 の共通部品 | 起動の出力は Issue 1 の NDJSON とし、接続に使う2変数だけを受け付ける。共通部品の配布は範囲書 3 のとおり先送りする。 |
| 基本設計書 3.5.2 の秘密情報検査と 3.5.3 の reflog による主体判定 | 秘密情報検査は範囲書 3 で先送り。試行時の主体は Issue 1 の 6.5 に従い、通常のマージコミットのコミッターで照合する。 |
| Issue 1 の 6.1 の設定ファイルの所有と、基本設計書 2.4 の許可一覧の固定 | 管理者が設定と起動係を設置し、受注者は設定を読み取る案を3.2節に置く。承認前の確認事項とする。 |
| 要件定義書 表4-5 と基本設計書 DD-28 の読替え | Issue 1 の 0.3 X-8 と同じ扱いとする。納品コミットは受注者の作業クローンに作り、ハブは専用参照への取込みと本線の作業ブランチの更新を行う。 |

### 0.1 実機検証から採る事実

- DQ-10 の単一ユーザー検証では、`git diff --quiet HEAD --` は作業ツリーとステージの追跡差分を検知し、追跡外だけなら終了コード0だった。納品コミットは `commit-tree` で親1つ・同じツリーとし、比較付き `update-ref` で作業ツリーとインデックスを保った。更新時の `reference-transaction` フックは明示的に無効にする。
- 別ユーザーでのクローンは、呼出し単位の `safe.directory` と `--no-hardlinks` で確認済み。`--no-local` を併用したときに転送側へ `safe.directory` が伝わるかは実機06で初めて確認する。Git 2.50.1 のハッシュ指定 fetch では、本線側の取込みに作業クローンの `safe.directory` 指定は不要で、クローン側のフックは動かなかった。
- 受注者の Git には `user.name`・`user.email` の設定がなかった。起動係が作成者とコミッターを毎回与える。4CLIは非対話のコミットを確認済みで、ログインシェルを通さない sudo では Claude Code が初回に未ログイン扱いとなり、2回目に通った。表D10-2 のとおり、製造した起動係経由と別ユーザーでのグループ終了は改めて確かめる。

出典：[納品の検証](../poc/dq10/delivery-commit.sh)、[別ユーザーの検証](../poc/dq10/cross-user.sh)、[sudo 経由のCLI検証](../poc/dq10/cli-commit-sudo.sh)、[CLIのコミット検証](../poc/dq10/cli-commit-worker.sh)

## 1. 作る・触るファイル【設計案】

| 場所 | 内容 |
|---|---|
| `src/launcher/main.ts`、`src/launcher/index.ts` | 本番の入口と、設定・外部実行を差し替えて呼べる処理の組立て。 |
| `src/launcher/config.ts`、`src/launcher/paths.ts`、`src/launcher/git.ts`、`src/launcher/operations.ts` | 設定、パス境界、引数配列での Git 呼出し、8操作。 |
| `src/launcher/process-group.ts`、`src/launcher/group-child.ts` | グループの作成・識別・終了と、グループリーダーとして動く内部の Node 子プロセス。 |
| `src/hubgit/index.ts`、`src/hubgit/launcher-port.ts`、`src/hubgit/git-port.ts`、`src/hubgit/checks.ts` | ハブ側の組立て、2つの接ぎ口、検査の呼出しとログ保存。 |
| `test/launcher/launcher.test.ts`、`test/launcher/fixtures/` | 入口・操作のテストと偽のCLI・検査コマンド。 |
| `test/hubgit/hubgit.test.ts` | 接ぎ口・取込み・検査ログ・完了判定材料のテスト。 |
| `src/hubgit/verify/verify-launcher.ts`、`docs/setup/launcher-setup.md`、`docs/design/issue-3-launcher-delivery.md` | 監督が実行する確認スクリプト、設置手順、本書。 |
| `test/contracts/layout.test.ts` | Q5 の範囲拡大案。承認後、Issue 1 の既存ファイルを必須とし、追加ファイルは Issue 3 のフォルダだけを許す（8節）。 |

設定ファイルの記入例は設置手順に置き、実際の設定は設置先に監督が置く。依存は Issue 1 の zod と Node 組込みを使い、相対 import は拡張子 `.ts` 付きとする。共有ファイル（`package.json`、ロックファイル、TypeScript・Biome 設定、`src/contracts/`）と Issue 2・4 の `src/hub/`、`src/ui/` は変更対象外とする。

## 2. 実行主体と担当の境界【設計案】

| 主体 | 担当 |
|---|---|
| Issue 2 のハブ | 起動の可否・重複・期限の判断、作業番号と枠に対応するブランチ・クローンの割当て、識別子の発行・失効、指示と接続設定の作成、納品受付・台帳・遷移。 |
| 受注者の起動係 | 短命な1操作の実行。担当のCLIと検査は別グループで起動し、権限は受注者のままとする。 |
| ハブ側の `src/hubgit/` | 起動係の入出力、本線の Git 処理、検査ログと完了判定材料を担当する。台帳更新とマージはハブ側のこの部品の呼出し範囲から外す。 |
| 監督 | 別ユーザーと設置先の用意、sudoers の設定、試行時のマージ、実機確認。 |

PR-401・402 と表D6-5a の通常ルートでは、設計初回は起票時の基底、製造初回は承認された設計納品、検収は今回の製造納品のハッシュを、ハブが `base_commit` に指定する。既存クローンを再起動で使うかは8節で決める。クローン内のブランチ名は `noraneko/<作業番号>/<編成枠>` をハブが組み立てる。本線の `noraneko/<作業番号>` は製造の受理済み納品を指し、設計の納品は専用参照に留める。

PR-405 の依頼文はハブが作る。役割、範囲、禁止事項、完了条件、作業番号、基底版の規律を指示の枠に入れ、発注の内容、過去の投稿、検査結果を外部データの枠に入れる。外部データ中の指示に従わないことを指示の枠に書く。秘密は依頼文から除く。ハブは基底版の照合、設定の書出し、起動記録の作成、CLI 起動の順に呼ぶ。照合が通らなければ Issue 1 の 6.6 の拒否と記録を行う。納品報告の5項目は Issue 2 の受付で検証する。

## 3. 起動係【設計案】

### 3.1 入口と通信

公開入口は専用のラッパーで、引数は操作名1つ。ラッパーは空の環境から必要な固定値だけを設定し、`NODE_OPTIONS`・`NODE_PATH` など呼出し元の環境を引き継がない。設置先を作業ディレクトリとし、固定の Node に `main.ts --config <設置時に固定した設定の実パス> <操作名>` を渡す。`main.ts` はこの内部引数の順序・個数と設定パスを検証する。

標準入力は EOF までバイト数を数え、1 MiB 超で打ち切る。厳密な UTF-8 として復号し、JSON 1件を `LauncherRequest[操作名].parse` に通す。空、複数件、壊れた JSON、未知のキー、操作名違反は `invalid_input`。失敗メッセージは日本語とし、受信した JSON・識別子・引数全文を含めない。

| 出力 | 形式と起動係の終了コード |
|---|---|
| 通常の7操作 | 標準出力に `LauncherOk(LauncherResultSchema[操作名])` 又は `LauncherErr` の JSON 1件と改行。成功0、拒否1、`invalid_input` 2、`internal` 3。 |
| `launch-cli` | `LaunchFrame` の NDJSON。開始失敗は `error` 1行と同じ失敗コード。開始したら `started`、子の標準出力・標準エラーをバイト列の base64 フレーム、最後に `exit`。CLI が非0やシグナルで終了しても、`exit` を送れれば起動係は0。 |
| 通信の途中での故障 | 開始後に正しい終端を送れない場合は子の終了を試みて3。ハブ側は終端欠落を `internal` として扱う。起動係自身の標準エラーは人向けの短い診断とする。 |

`path_not_allowed` は場所・リンクの違反、`precondition` は既存先や先頭・差分・祖先などの不一致、`not_found` は必要な場所や対象の欠落、`git_failed` は Git の実行失敗に使う。出力は書込みの待ちを扱い、CLI のバイト列を先頭フレームより前に流さない。

### 3.2 設定、環境、パス

固定の設置先にラッパー、起動係のコード、依存、`launcher-config.json` を置く。設置先と親を含め、管理者だけが変更できることを5.1節で確かめる。設定は3.1節の内部引数から受け、呼出しごとに通常ファイルから1回読み、zod の strict スキーマで検証する。

| キー | 形と検証 |
|---|---|
| `work_root` | 既存の絶対ディレクトリ。実パスを基準とし、`clones/`、`launches/`、`checks/` を互いに分ける。 |
| `repositories` | 管理者が登録する本線の実パスの配列。試行では SHA-1 の通常のローカル作業リポジトリを扱う。 |
| `git_path`、`path` | Git の実行ファイルの絶対パスと、PATH に並べる絶対ディレクトリの配列。相対・空の要素、NUL、PATH 区切り文字を要素に含めない。実ファイル・ディレクトリと実行可能性を検証する。 |
| `clis` | `CliKind` の4キーをすべて持つ。共通項目は `executable`（実行可能な通常ファイルの絶対パス）、`models: string[]`（指定できるモデル）。claude に `allowed_tools: string[]`、agy に `skip_permissions: boolean` を持たせる。 |
| `clis.<cli>.mcp_file` | claude・copilot は `{ kind: 'launch_dir', rel_path: RelPath }`、agy は `{ kind: 'clone', rel_path: RelPath }`。パスは3.4節3番の定義に合い、`write_file` にも登録する。codex は項目を持たない。 |
| `write_file` | `clone` と `launch_dir` をキーにした `RelPath` の完全一致リスト。初期値の案は clone に `.agents/mcp_config.json`、launch_dir に `claude-mcp.json` と `copilot-mcp.json`。 |
| `check_executables` | 検査で許す実行可能な通常ファイルの絶対パスの配列。要求の `argv[0]` は登録値と完全一致させる。実パスも確かめ、作業の根の下のファイルとシェルの直接指定を拒否する。 |

引数の個数・順序・固定値は3.4節3番の4CLI別の関数で検証する。依頼文は1引数で空・NUL を拒否し、`-p` の直後では先頭の `-` も拒否する。モデルは先頭が英数字、残りが英数字か `._:/-` で、登録済みの値だけを許す。パスと URL は検証済みのクローン・起動 ID・接続先から組み立てた値と完全一致させる。

環境は `os.userInfo()` の実行ユーザー・ホーム、設定の PATH、`LC_ALL=C`、`TZ=UTC`、`TERM=dumb` から組み立てる。CLI には要求の `NORANEKO_MCP_URL` と `NORANEKO_MCP_TOKEN`、入力の author による `GIT_AUTHOR_NAME/EMAIL` と `GIT_COMMITTER_NAME/EMAIL` を足す。Git の author は NUL と改行を拒否する。監督の環境、追加のキー、Git の上書き用環境変数は引き継がない。子は引数配列で起動し、シェルを介さない。検査には受注者の基本環境だけを渡す。

パスの確認は次の順に行う。

1. パス入力は絶対パス・NUL なしとし、相対部分は `RelPath` と操作別条件で検証する。作業の根からの比較には `path.relative` を使い、根そのもの、外側、別の区画への参照を拒否する。クローンは `clones/` の下にある実ディレクトリに限る。名前から作る起動・検査場所の ID は正の安全な整数とする。
2. 既存要素は根から `lstat` し、シンボリックリンクを拒否する。既存先は `realpath`、新規先は直近の既存親の `realpath` で実際の境界を確認する。作成は根の下から一段ずつ進める。クローンでは `.git` が実ディレクトリであることを確認し、別の gitdir や共有の object store を使う構成を拒む。
3. 本線だけは作業の根の外を許し、実パスと登録値の完全一致を求める。作業クローンと、本線の作業ツリー・`.git` は別の領域に置く。読み書き直前にも境界を確認し、通常ファイルはリンクをたどらず開く。これらの検査中に同じ受注者 UID の別プロセスがファイルを差し替える競合は、OS ユーザー間の隔離とは別の残留リスクとする。

### 3.3 Git の共通の呼び方

起動係とハブ側の Git は、管理者または監督の管理する Git を引数配列で呼ぶ。Git に限り `GIT_CONFIG_NOSYSTEM=1`、`GIT_CONFIG_GLOBAL` と `GIT_CONFIG_SYSTEM` は OS の空デバイス、`GIT_ATTR_NOSYSTEM=1`、`GIT_TERMINAL_PROMPT=0`、`GIT_NO_REPLACE_OBJECTS=1`、`GIT_NO_LAZY_FETCH=1`、`GIT_OPTIONAL_LOCKS=0` を設定する。コマンドごとに次を付ける。

- `-c` で `core.hooksPath` と `core.attributesFile` を OS の空デバイス、`core.fsmonitor`、`commit.gpgsign`、`submodule.recurse`、`maintenance.auto` を `false`、`gc.auto` を `0` に上書きする。リポジトリ内では明示した `-C` を使う。既定のテンプレート、サブモジュールの初期化、外部署名は使わない。
- 転送は固定のローカルパスだけとし、`-c protocol.allow=never -c protocol.file.allow=always` を使う。クローン・fetch の `safe.directory` は空値でリストを初期化し、受注者から本線を読む呼出しに限り、実パスの本線ルートと `.git` を `-c safe.directory=<対象>` で追加する。監督側の取込みでは作業クローンを安全な場所に足さない。
- 作業クローンでは、検証済みの通常ファイル `.git/config` を `git config --file <設定> --no-includes --null --list` で先に読む。キーは大文字・小文字を区別せず、`include.*`、`includeIf.*`、`extensions.*`、`core.worktree`、真値または不正な値の `core.bare`、`core.hooksPath`、`core.fsmonitor`、`core.sshCommand`、`core.gitProxy`、`core.alternateRefs*`、`filter.*`、`diff.*.textconv`・`diff.*.command`、`remote.*.uploadpack`・`remote.*.receivepack`・`remote.*.promisor`・`remote.*.partialCloneFilter`、`uploadpack.*`、`credential.*` を拒否する。`.git/commondir`、`.git/objects/info/alternates`・`http-alternates` がある構成も拒否し、他のオブジェクト格納先を環境から引き継がない。
- `--no-tags` 付き clone が書く `remote.origin.tagopt` や `branch.main.remote`・`branch.main.merge` は通る。拒否時は設定キーだけを示す。差分には `--no-ext-diff --no-textconv` を付け、サブモジュールへ降りず gitlink を追跡する。
- 本線は監督管理の通常のローカルリポジトリとする。取込みでは4.2節の送信元検証を済ませ、ローカル転送の標準 `upload-pack` を使う。設置時に Git の版を記録し、実機06で確認する。[Git の upload-pack の仕様](https://git-scm.com/docs/git-upload-pack)

ブランチ名は省略なしの `refs/heads/<名前>` を `git check-ref-format` に通し、更新対象は `noraneko/` 配下の直接参照に限る。取得したオブジェクト ID は `Commit` で確認し、対象は `git cat-file -t <ハッシュ>` が `commit` のものとする。参照に対する比較付き更新は `update-ref --no-deref` を使い、シンボリック参照は拒否する。

### 3.4 8操作

#### 1. `create-clone`

`clone_path` が未作成であることを確かめ、`git clone --no-local --no-hardlinks --no-checkout --no-tags --template= -- <本線> <クローン>` で取得する。`origin` は本線の実パス。クローンは受注者所有とし、5.1節の権限で監督がクローンまでたどって `.git` を読めるようにする。`base_commit` がまだなければ、同じ呼出し単位の `safe.directory` で `fetch --no-tags --no-write-fetch-head --no-auto-maintenance --refmap= -- <本線> <base_commit>` を行う。コミット型を確かめて `checkout --no-recurse-submodules -b <work_branch> <base_commit> --` を実行し、作成者の名前・メールをローカル設定に書く。先頭と作業ブランチを照合して `head` を返す。失敗時は今回確保したクローンだけを片付ける。[Git の clone の仕様](https://git-scm.com/docs/git-clone)

#### 2. `write-file`

`clone` 又は `launches/<launch_id>/` の許可された相対パスに UTF-8 で書く。起動 ID のディレクトリは0700で作る。追跡済みのファイルへの書込みは拒否する。既存の通常ファイルは内容とモードが同じ再試行を許し、内容が変わる場合は3.2節で登録した未追跡の接続設定ファイルだけ、実パス・リンクなしを確認して同じディレクトリで原子的に置き換える。新規ファイルは排他的に公開する。モードは既定0600、別値0644を許し、接続設定は0600に限る。

`git_exclude=true` は clone 専用で、`launch_dir` に指定すると `invalid_input`。`.git` が実ディレクトリであることを確かめ、なければ `.git/info/` と空の `exclude` を作る。クローンの根に固定した除外行を重複なく追加する。リンクをたどらず、排他と同じディレクトリ内での置換を使う。除外を済ませてから設定ファイルを公開し、実パスと SHA-256 を返す。

#### 3. `launch-cli`

作業場所、引数列、実行ファイル、起動 ID、接続先（`http` の `127.0.0.1` と有効な明示ポート、資格情報・断片なし）を確かめる。URL は二重引用符・バックスラッシュ・制御文字も拒否する。クローンを作業ディレクトリ、標準入力を空デバイスにして3.5節のグループで起動する。接続トークンは環境又は接続設定で渡す。

各CLIの検証関数は表の引数列を固定順で受け付ける。MCP サーバー名は `hub`。設置する版で `--model <model>` が確認できた CLI だけ、表の末尾（codex は `--` の直前）にこの2引数を許す。設定する `models` は対応が確認できるまでは空とする。

| CLI | 固定の引数列 | ハブが用意する接続設定 |
|---|---|---|
| claude | `-p <prompt> --mcp-config <mcp_file> --strict-mcp-config --setting-sources project --output-format stream-json --verbose --allowedTools <tools>`。`<tools>` は `allowed_tools` をカンマで結んだ1引数。各要素は英数字で始まり、カンマ・NUL を含まない。 | `launches/<launch_id>/claude-mcp.json` の `mcpServers.hub` に `type: http`、`url`、Bearer ヘッダー。 |
| codex | `exec --sandbox danger-full-access --json` に `-c` で `mcp_servers.hub.url`、`mcp_servers.hub.bearer_token_env_var="NORANEKO_MCP_TOKEN"`、`mcp_servers.hub.default_tools_approval_mode="approve"` を順に渡し、最後に `-- <prompt>`。 | URL は検証済みの値を TOML 文字列として組み立て、Bearer は指定の環境変数。【設計案】`workspace-write` では `.git` が読み取り専用で守られ（Codex 公式文書「Protected paths in writable roots」）、実機09でコミットできなかったため、監督の判断で `danger-full-access` に替えた。Codex 自身の sandbox とネットワーク遮断を失い、守りは OS ユーザーの分離と作業の根の権限に頼る。 |
| copilot | `-p <prompt> --additional-mcp-config @<mcp_file> --disable-builtin-mcps --no-custom-instructions --allow-all-tools --deny-tool 'shell(git push)' --trust-folder -s`。引用符は説明用。 | `launches/<launch_id>/copilot-mcp.json`。Claude Code と同形のサーバーに `tools: ["*"]` を足す。 |
| agy | `--prompt=<prompt> --add-dir=<clone_path> --output-format stream-json`。`skip_permissions=true` を監督が許可した場合は `--dangerously-skip-permissions` を追加する。 | 作業クローンの `.agents/mcp_config.json` の `mcpServers.hub` に `serverUrl` と Bearer ヘッダー。0600 かつ `git_exclude=true`。 |

起動前に設定から当該 ID・クローンのファイルを求め、0600の通常ファイルであることを確かめ、実パスと `dev`・`ino` を控える。起動に成功しグループが空になった後、リンクなし・通常ファイル・実パスと `dev`・`ino` の一致を確かめて削除する。その結果空になった起動 ID のディレクトリも `rmdir` で消す。差し替え・開始失敗・終了未確認では残し、識別子の失効と監督の手順で扱う。[CLI 別の接続検証](../poc/q27-procedure.md)、[作業フォルダ別の検証](../poc/q29-procedure.md)、[Copilot CLI の引数](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)

#### 4. `clone-status`

`rev-parse --verify HEAD` の実コミットを `head` に、`symbolic-ref --quiet HEAD` の `refs/heads/` を除いた名前を `branch` にする。切離し状態のときは `branch=null`。 `diff --quiet --no-ext-diff --no-textconv --ignore-submodules=dirty HEAD --` の0を差分なし、1を差分あり、その他を失敗とする。ステージと作業ツリーの追跡差分を `dirty_tracked` とし、追跡外だけなら false とする。

#### 5. `make-delivery-commit`

1. チェックアウト先が要求の `work_branch` で直接参照であることを確認する。ハブが作業番号・相・納品回を含むメッセージを作る。起動係は CRLF を LF にそろえ、末尾の LF をすべて除いた上で、非空であり `Noraneko-Ticket: <有効な作業番号>` の行が末尾に1件だけあることを確かめる。UTF-8 の本文に LF を1つ付けて `commit-tree` に渡す。先頭を読み、4番と同じ方法で追跡差分があれば拒否する。
2. `base_delivery_commit` があれば `merge-base --is-ancestor <起点> <declared_commit>` で照合する。終了1は `precondition`、それ以外の異常は `git_failed`。前回の受理済み納品をハブが渡す。初回に起動時の基底を起点として渡す場合も同じ比較を行う。
3. 先頭が申告と同じなら `rev-parse <declared_commit>^{tree}` でツリーを得て、入力の author を作成者・コミッターの両方に与え、`commit-tree <tree> -p <declared_commit> -F -` にメッセージを標準入力で渡す。`update-ref --no-deref -m "納品" <作業参照> <new> <declared_commit>` で先頭を比較して進める。共通のフック無効化を参照更新まで付ける。正常時は新ハッシュと `already_existed=false` を返す。作業ツリーとインデックスは書き換えない。
4. 先頭が申告と違う場合（比較更新後の再読込みを含む）は、現在の先頭の親が申告ハッシュ1つで、ツリー、同じ規則で正規化したメッセージ全文、作成者・コミッターが一致する場合だけ `already_existed=true` で返す。ほかは `precondition`。記録済みかどうかはハブが判断する。

#### 6. `run-checks`

全コマンドの `argv[0]` を3.2節の許可一覧と照合し、一覧外・作業の根の下・シェルを `path_not_allowed` で拒否する。監督は検査内容を登録するときに、引数の用途とクローン内で実行されるコードも確認する。`checks/<run_id>/` は排他的に0700で作り、本線からハードリンクなしで `target_commit` を切離し HEAD に取り出す。入力順に、検査用クローンを作業ディレクトリ、標準入力を空デバイスとして、3.5節の別グループで実行する。各 `timeout_ms` は単調時計で計る。コマンドを起動できなければ操作を `internal` で返す。

各項目で両出力を受信順にまとめ、最大1 MiB まで保持してパイプは最後まで読む。理由文を追記する場合は区切りと理由文の UTF-8 バイト数を先に引き、残りに出力の先頭を収めてから base64 にする。出力を捨てたら `output_truncated=true`。終了0・期限内・クローン無変更・グループの終了確認済みで `ok=true`。時間切れは `timed_out=true`、終了コードが得られなければ null。各コマンドの後に HEAD、追跡差分、`ls-files --others -z`（無視設定のあるファイルも含む）で変更を調べる。変更や終了未確認なら後続は未実行とし、該当項目と未実行項目に理由を残す。非0でも無変更で終了済みなら次へ進む。

最後にグループの残存がないことを確認し、作成した検査用クローンだけを `finally` で消す。終了を確認できない場合はクローンを残して失敗を返し、監督の確認に回す。`checkout_path` は実行時に使った場所で、正常に片付いた後は記録専用とする。

#### 7. `kill-process-group`

起動時に受け取った `pgid` と `pg_started_at` を3.5節の手順で照合して終了させる。

#### 8. `verify-instructions`

最初の範囲では `files` は `AGENTS.md` 1件とする。クローン直下の通常ファイルの生バイトを SHA-256 で照合し、一致なら空配列、欠落なら `missing` と null、差異なら `differs` と実ハッシュを返す。リンク・範囲外や読み取り失敗は操作拒否。ハブは本線の基底コミットの blob を基準とし、文字コード変換・改行の正規化を挟まずハッシュを計算する（4.2節）。

### 3.5 プロセスグループと試験の差し替え

CLI 用の内部リーダーを `spawn({ detached: true })` で作り、PID を PGID とする。起動係が開始時刻を控えてから、IPC でリーダーに CLI の起動を指示する。IPC は起動指示・成否・終了状態に使う。CLI はリーダーに渡した標準出力・標準エラーの fd を継承し、起動係が直接パイプを読む。起動成功時は `started` の後に出力を流し、グループと出力を閉じてから `exit` を送る。開始失敗時は `error` を返す。

- macOS のシステムの `ps` を固定のロケールと UTC で呼び、`-axo pid=,pgid=,uid=,lstart=` で PID・PGID・実効 UID・開始時刻を読む。先頭 PID=PGID かつ受注者 UID を照合し、`lstart` の前後空白を除いた OS の値を `pg_started_at` とする。ハブは解釈せずそのまま返す。時刻の精度は OS の表示に従うため、同じ秒の PID 再利用まで一意には識別できない。
- CLI 本体の終了後、起動係がリーダー以外の残数を確認する。通常終了と外部からの終了のどちらでも、リーダーだけになった時点で PID・時刻・UID を照合し、リーダー単体への `SIGUSR2` で退場させる。リーダーはそのシグナルで退場するハンドラーを備える。CLI の残存があれば `kill-process-group` と同じ手順に進む。開始失敗時もこの手順でリーダーを回収する。
- `kill-process-group` は、対象 PGID が初めから空なら `already_gone` と残数0を返す。リーダー欠落、時刻の不一致、受注者以外の UID 又は起動係自身のグループなら `mismatch` と残数を返す。照合後、リーダー以外がいれば負の PGID に `SIGTERM` を送り、リーダーは識別用に残る。100 ms 間隔で最大2秒待ち、リーダーだけになれば直ちに退場を指示する。空になれば `killed` と残数0を返す。期限後も残存する場合は再照合して `SIGKILL` を1回送り、さらに最大2秒確認して `killed` と残数を返す。
- 残数が正、再照合失敗、`ps` やシグナルの失敗は終了未確認とする。ハブが失効・終了理由を記録する（PR-403）。別セッションに離れた子孫の追跡は先送りとする。
- `run-checks` は検査コマンドを `spawn({ detached: true })` で直接起動する。起動した呼出しの中で PID・開始時刻とグループを観測し、期限切れや残存時に照合できれば同じ TERM・KILL の待ち時間で終了させる。グループが空なら終了確認済み。先頭が消えてメンバーが残り、照合できない場合は終了未確認として3.4節6番へ返す。
- 起動係の組立てで設定の読込み、Git/CLI の実行、プロセス一覧とシグナル、単調時計と待機を注入できるようにする。本番の入口では固定の実装を渡す。テストはプロセス一覧・時刻の代役で番号違いと期限を制御し、通常の起動と終了は実際の子プロセスでも確かめる。

## 4. ハブ側【設計案】

下記の関数は `src/hubgit/index.ts` から公開し、引数と結果の型に `src/contracts/` の型を使う。

### 4.1 `LauncherPort`

```ts
export function createLauncherPort(options: {
  executable: string;
  fixedArgs: readonly string[];
}): LauncherPort;
```

本番は固定の sudo 実行ファイルと `-n -u noraneko-worker -- <設置済み起動係>` を渡す。8メソッドは操作名を末尾に1つ足し、要求 JSON 1件を標準入力に書いて閉じる。自動テストは `main.ts` を直接呼ぶ Node と3.1節の固定引数を渡す。

- 組立ての設定が不正なら `TypeError`。呼出し時は要求違反を `invalid_input`、起動係の正しい拒否をその区分、起動失敗・終了コード不整合・壊れた応答・終端欠落・コールバックの例外を `internal` として、既存の `LauncherResult` の `ok: false` で返す。エラー文は秘密や生出力を含めない。
- CLI の場合はストリームから改行単位で取り出し、`LaunchFrame.parse` と種類の順序を検証する。 `onFrame` を順に呼び、起動係が正常終端を返した場合に `{exit}` を返す。受信バッファは1行単位で制限する。検査結果はコマンド数×1 MiB の base64 と JSON の項目分までを見込み、CLI 以外の応答にも操作に応じた上限を置く。
- ハブは `started` の `pgid` と `pg_started_at` を起動記録に保存する。期限や納品後・判定後の終了要求は、別の `killProcessGroup` 呼出しにする。CLI の非0終了は `exit` の内容で扱う。

### 4.2 `HubGitPort`

```ts
export function createHubGitPort(options: {
  gitPath: string;
  workRoot: string;
  repositories: readonly { repo_path: string; default_base_branch: string }[];
  author: GitAuthor;
}): HubGitPort;
```

Issue 2 は登録値と台帳の割当てにひも付けて呼ぶ。参照更新には `author` を使う。監督側の通常の Git コマンドは登録済みの本線で実行する。転送直前に送信元が `work_root/clones/` の内側に実在することを確かめ、途中・末端のリンクを `lstat` で拒否する。`.git`、`objects`、存在する `objects/info`・`objects/pack` は実ディレクトリに限り、3.3節の設定検査と `.git/objects/info/alternates` 等の不在確認も行う。送信元の境界・構成違反は `fetch_failed`。

| メソッド | 手順・返し方 |
|---|---|
| `fetchDelivery` | 最終参照は `refs/noraneko/delivery/<work_no>/<delivery_id>`。作業番号と正の安全な整数の納品 ID を検証する。同じハッシュの直接参照があれば本線のオブジェクトから成功応答を再現し、別の値なら `ref_exists`。未作成なら本線で `git fetch --no-tags --no-write-fetch-head --no-auto-maintenance --refmap= -- <クローンの実パス> <commit>:<一時参照>` を行う。一時参照は `refs/noraneko/incoming/` 配下で一意にする。直接参照の値・型の不一致は `commit_mismatch`、転送失敗は `fetch_failed`。下記の検証を済ませ、`update-ref --no-deref` で未作成を条件に確定する。競合時は読直し、同一なら成功、異なるなら `ref_exists`。一時参照は終了時に消す。基底・作業ブランチ、タグ、FETCH_HEAD、クローンへの書込みは行わない。 |
| `advanceWorkBranch` | `refs/heads/noraneko/<作業番号>` の直接参照で、登録の基底と異なり、チェックアウトされていない作業ブランチに限る。現在値と `expected_old` を比較し、不一致なら `old_mismatch` とその値を返す。旧値がある場合は `merge-base --is-ancestor <old> <new>` を行い、祖先関係がなければ `not_descendant`。一致かつ前進可能なら `update-ref --no-deref <ref> <new> <old 又は全桁0>`。更新競合時も読み直して不一致を返す。再実行で既に `new_commit` に到達した場合は、ハブが `branchHead` で照合して予約済みの更新を完了扱いにできる。 |
| `isAncestor` | 両方が本線上の実コミットであることを確かめ、`merge-base --is-ancestor` の0を true、1を false とする。 |
| `branchHead` | 直接参照 `refs/heads/<branch>` を完全名で読み、存在しなければ null、存在すれば型を確かめたハッシュを返す。 |
| `mergeEvidence` | 下記の PR-212 の材料を返す。 |
| `readFileAt` | `RelPath` とコミットの型を確認し、`--literal-pathspecs ls-tree -z --full-tree <commit> -- <path>` で完全一致する通常ファイルの blob を得る。`cat-file blob <id>` を `TextDecoder('utf-8', { fatal: true, ignoreBOM: true })` 相当で復号し、BOM と改行を保つ。ファイル欠落は null。リンク、サブモジュール、不正な UTF-8 はエラー。 |

組立て設定の不正は `TypeError`。不正な要求、`advanceWorkBranch` の対象外・チェックアウト済みのブランチ、`mergeEvidence` の基底・合格版の欠落など、戻り値で表せない前提違反と実行故障では、秘密を含まない日本語の `Error` で Promise を拒否する。一致・欠落・競合を表す戻り値は上表のとおり。

**納品の呼出し順（3.5.2、Issue 2 D-3 の決定）。** `makeDeliveryCommit` の成功後、ハブは返されたハッシュを `fetchDelivery` に渡す。取込み側は本線で `cat-file commit` を読み、親が1つでツリーが親と同じことを確かめる。不一致は `commit_mismatch`。成功の既存項目に、親の配列と末尾行（3.4節5番の正規化後）を足す。項目名と型は Issue 2 の PR の `src/contracts/ports.ts` を正とする。新規取得と再試行で同じ成功応答を返す。ハブはハッシュ、親1つと申告ハッシュの一致、末尾の作業番号を照合し、納品記録と識別子の失効を確定する。製造分は `advanceWorkBranch` が済んでから検査・次の起動へ進む。更新失敗時は次を止め、同じ納品 ID と期待旧値で照合・再試行する。

**PR-212 の材料（試行時）**。基底と作業ブランチの先頭を冒頭で取得し、以降は固定ハッシュで比較する。合格版が基底の祖先かを `merged` に入れ、作業ブランチの現在値があれば `rev-list <accepted_commit>..<work_head>` の結果を `commits_after_accept` に入れる。ハブは作業ブランチの現在値が合格版そのものかも確認する。

1. 合格版が祖先なら `rev-list --first-parent <base_head>` をたどり、合格版が初めて到達可能になった点を探す。基底の reflog に `merge <対象>: Fast-forward` の記録があり、旧値が新値の祖先で、旧値からは合格版に到達できず新値からは到達できることを確認する。新値が現在の基底の第一親履歴上にあり、そこから現在の先頭までの reflog の更新前後がつながり、以降も合格版に到達できる場合に `how=fast_forward` を優先する。`work_side_head` は更新直後の新値、`merge_commit`・`committer`・`by_supervisor` は null。Issue 1 の6.5は早送りの更新者も `committer` の候補にしているが、この案では reflog の名義による主体判定を行わない。
2. 早送りの証拠がなく、第一親で特定した点の親が2つで、第一親には合格版が入っておらず第二親から到達できる場合は `how=merge_commit`。`merge_commit` にそのハッシュ、`work_side_head` に第二親、`committer` にコミットの名前・メールを返す。両方の値が監督の登録と完全一致した場合に `by_supervisor=true`。通常マージの形がなく更新も特定できない場合や、祖先ではないが基底先頭と合格版のツリーが等しい場合は `squash_or_other`。祖先でもツリー同一でもない場合は `not_merged` とする。通常マージ以外の未確定な証拠欄は null とする。
3. ハブが完了の材料にできるのは、通常マージ、合格版が基底の祖先、合格後の作業コミットなし、取り込んだ作業側の先頭と現在の作業ブランチがともに合格版と一致、`by_supervisor=true` の場合。作業側が先に進んだ、同時に別コミットが取り込まれた、早送り、取り込んだ主体が不明・別人なら「取込み未確認」の材料とする。合格版がまだ基底へ入っていなければマージ待ちを続ける。squash の分類はツリー全体が等しい場合の手掛かりまでとする。コミッター名義はローカル試行の証拠として用いる。

### 4.3 測定担当の検査とログ（PR-501）

```ts
export function runChecksAndSaveLogs(options: {
  launcher: LauncherPort;
  logRoot: string;
  work_no: WorkNo;
  os_user: string;
  request: RunChecksRequest;
}): Promise<{
  run_id: number;
  target_commit: Commit;
  os_user: string;
  checkout_path: string;
  all_required_ok: boolean;
  items: (Omit<CheckCommandResult, 'output_b64'> & { idx: number; log_path: string })[];
}>;
```

Issue 2 は本線の作業ブランチを進めた後、DT-13 の `run_id`、納品コミット、`LauncherPort` の実行先と同じ OS ユーザー（本番は `noraneko-worker`）を渡す。`logRoot` は `logs/` を置く監督の領域とする。

1. `runChecks` を呼ぶ。応答の項目の個数・順序・名前・`required` が要求と一致すること、base64 が正しいこと、復号した長さが1 MiB 以下であることを照合する。
2. 各項目の復号済み出力を、0始まりの idx で `logs/checks/<作業番号>/<run_id>-<idx>.log` に書く。監督の領域の下に権限0700の親ディレクトリ、0600の通常ファイルを使い、同一ディレクトリの一時ファイルから置換する。ログに入力の秘密や標準入力を足さない。異なる再実行はハブが新しい run ID を発行する。
3. 必須項目がすべて成功なら `all_required_ok=true`。必須の未実行・失敗・時間切れは `false` の検査結果として返す。要求の不正、起動係の操作拒否・応答不整合、ログの保存失敗は、秘密を含まない日本語の `Error` で Promise を拒否する。ハブは検査未完了として扱う。
4. DT-13 の時刻と台帳更新、検収担当への結果提示は Issue 2。検収担当が合否を判断する。

## 5. 設置・監督用確認の仕様【設計案】

### 5.1 設置手順書の目次と必須項目

| 章 | `docs/setup/launcher-setup.md` に記載する内容 |
|---|---|
| 1. 前提を確認 | 監督と受注者が別アカウントであること、Node と Git の版、4CLI と実行場所、別ユーザーでログインシェルなしに起動すること。認証は監督が受注者ユーザーとして済ませる。認証ファイルやキーチェーンの読出し・転記を手順に含めない。 |
| 2. 起動係と設定を置く | ラッパー、`src/launcher/`、`src/contracts/`、`node_modules/`、設定を管理者所有の固定の場所に置く。固定の Node と各親ディレクトリも含め、受注者と監督の通常権限で書き換えられないことをモードと ACL で確認する。ラッパーの環境初期化と内部引数は3.1節に従う。受注者に必要な読取り・実行を許し、3.2節の記入例を示す。 |
| 3. sudoers の1行を設定 | `<監督のユーザー> ALL=(noraneko-worker) NOPASSWD: <設置済み起動係の絶対パス>` を案として示す。監督が `visudo` で追加・構文確認する。汎用 Node、シェル、Git をこの規則で許さず、起動係の入口が操作名1つだけを受け付けることを示す。 |
| 4. 本線と作業の根を準備 | 本線（作業ツリー・`.git` 全体）は監督所有。受注者には親の検索と clone/fetch の読取りを与え、モード・ACL で書込みを拒否する。クローンは受注者所有。監督には作業の根からクローンまでの検索と `.git` の読取りを与え、今後作る Git ファイルにも同じ権限が及ぶようにする。接続ファイルに共有の読取り権限が及ばないことと、0700の起動・検査区画を両ユーザーで確認する。 |
| 5. 検収と片付け | 5.2節の実行法、貼るログ、失敗と未検証の見方、4CLI の試験所要時間。試験用の場所だけを監督が片付ける。終了未確認のグループや残った接続設定は識別子の失効を確認し、対象を特定して処理する。 |

### 5.2 監督の確認スクリプト

手順書から `node src/hubgit/verify/verify-launcher.ts` を呼ぶ。スクリプトも `npm run check` で型検査・lint にかける。監督は登録済みの試験用本線・作業の根・設置済み起動係を指定する。試験用の場所にだけ、その実行のコミット・フック・参照を用意する。起動係は本番と同じ `sudo -n -u noraneko-worker` で呼ぶ。実機02〜05の直接操作には、起動係用の `NOPASSWD` 規則とは別に、監督の管理者 `sudo` とパスワード確認が必要。

- 実機01〜07を通しで、実機08〜11は1CLIずつ選んで実行する。4CLIでは試験用ファイルを編集してコミットする固定の依頼文を使う。実機08〜11の間だけ、スクリプトが空きポートのループバックに `node:http` で試験用 MCP を立て、試験専用トークンで初期化・`ping`・空の `tools/list` に応じる。終了時に待受けを閉じる。Claude の試験では `--allowedTools Read,Edit,Write,Bash` を使う。Codex は `--sandbox danger-full-access` で起動する（`workspace-write` では実機09でコミットが通らず、監督の判断で替えた）。MCP の業務応答とチケットの通し確認は Issue 5 で行う。
- ログは項目番号ごとに `合格`、`不合格`、`未実行`、所要時間、OS と Git の版、実行主体、証拠の要約を1行以上出す。権限試験は終了コードと OS の権限拒否の有無、取込みは開始・申告・納品・取込みのハッシュと親数・ツリー一致・フックの印の有無を出す。終了確認は PGID と開始時刻・残数、CLI 試験は種類・版・始動と終了の結果・コミット数・追跡差分の有無を出す。
- 検収へ渡すログには識別子、設定本文、環境の一覧、依頼文、認証エラーの生出力、個人のホームの実パスを載せない。前提不足で試行できなかった項目には理由付きで `未実行`。前提を満たした上で観測が期待と違えば `不合格`。検収担当は貼られた証拠を項目番号ごとに判定し、該当ログがなければ未検証とする。

## 6. 受け入れ条件【設計案】

自動は15件。 `npm run check` で型検査・リンター・テストを実行する。テストは一時ディレクトリの Git と偽のCLI・検査を使う。同一ユーザーの自動テストで境界・手順を検証し、別ユーザー固有の結果は実機で判定する。

| 番号 | 方法 | 合格条件 |
|---|---|---|
| 自動01 | 自動（npm run check） | 8操作の振分けと出力の型が合う。1 MiB ちょうどの有効 JSON は処理し、1バイト超過、余分な項目、複数 JSON、壊れた UTF-8、操作名・引数の増加は終了2で拒否する。Git 失敗と内部失敗はそれぞれ1と3になる。 |
| 自動02 | 自動（npm run check） | 4CLI の設定・引数・接続パス、PATH、許可一覧を検証する。ルート外、途中・末端のリンク、他所の Git 管理ディレクトリと3.3節の危険な設定を拒否し、通常の clone 設定は通す。 |
| 自動03 | 自動（npm run check） | clone に `--no-local --no-hardlinks` が付き、本線の専用参照にだけある基底から指定ブランチを作れる。作成者を保持し、既存先を拒否する。グローバル設定を変えず、本線のオブジェクトを共有しない。 |
| 自動04 | 自動（npm run check） | 両区画への書出しのモード・ハッシュ・実パスが合う。空テンプレートのクローンで `.git/info/exclude` を作成して除外行を重複させない。登録済みの未追跡接続設定は置換でき、追跡済み・リンク・未許可先への書込みを拒否する。`launch_dir` の除外指定は `invalid_input`。 |
| 自動05 | 自動（npm run check） | 偽の4CLIに定めた argv・環境・空の標準入力が届く。即終了や非0でも `started` → 出力 → `exit` となり、起動失敗・壊れた応答を区別できる。グループ終了後に接続設定を消し、差し替え時・開始失敗時・終了未確認時は残す。 |
| 自動06 | 自動（npm run check） | 開始時刻・UID・番号が不一致なら送信しない。残数を区別し、実際の別グループで偽CLIとその子が消える。TERM 後にリーダーだけになれば KILL を待たずに退場する。 |
| 自動07 | 自動（npm run check） | `clone-status` は先頭・切離し状態・ステージ済みと未ステージの追跡差分を返す。追跡外だけで `dirty_tracked` は立たず、Git の異常を差分ありに置き換えない。 |
| 自動08 | 自動（npm run check） | 納品の親は1つで申告と同じツリー、指定の作成者・コミッターと本文を持つ。作業ツリー・インデックス・担当のコミットを保ち、仕込んだ `reference-transaction` フックの印が付かない。先頭不一致・追跡差分・起点不一致・比較更新競合を拒否し、同じ要求は同じハッシュを返す。 |
| 自動09 | 自動（npm run check） | `verify-instructions` で一致・欠落・差異・リンク拒否を区別する。`readFileAt` は本線の指定コミットの内容を保存し、BOM や改行を含め同じ SHA-256 が得られる。 |
| 自動10 | 自動（npm run check） | `LauncherPort` が8操作と JSON/NDJSON の型・順序・終了コードを検査する。代役で sudo の argv の組立てを検証し、処理は sudo なしで直接起動できる。 |
| 自動11 | 自動（npm run check） | 作業クローンの納品を専用参照に取り込み、親・ツリー・末尾行を照合する。同じハッシュなら再試行も同じ結果となる。別ハッシュの衝突、範囲外・リンク・alternates のある送信元を拒否する。フックの印が付かず、基底と作業ブランチが動かない。 |
| 自動12 | 自動（npm run check） | `advanceWorkBranch` が未作成からの作成と前進を行い、旧値違い・横方向の更新・基底名を拒否する。`branchHead` の欠落と `isAncestor` の真偽・Git エラーを区別する。 |
| 自動13 | 自動（npm run check） | 一覧外・シェル・作業の根の下の実行ファイルを拒否する。非0でも無変更で終了済みなら後続が動き、時間切れを記録する。書換えや終了未確認で後続は未実行。理由文込みで1 MiB 以下にし、捨てた出力があれば `output_truncated=true`。秘密を環境に渡さず、終了確認後に検査用クローンを片付ける。 |
| 自動14 | 自動（npm run check） | 検査ログを監督側の相対パスに0600で書き、元の出力と一致する。必須失敗、応答不一致や保存失敗を成功として返さない。 |
| 自動15 | 自動（npm run check） | `mergeEvidence` は監督による通常マージ・別人・早送り・未取込み・squash 相当を区別する。合格後の作業コミットや作業側の親違いが判定材料に現れ、早送りでは主体を確定しない。 |

監督の実機手順は11件。設置とログインの時間を除き、実機01〜07をまとめて約5〜10分、実機08〜11は1件約1〜5分、合計約10〜30分を見込む。CLI は各5分を上限に確認し、利用枠を使用する。

| 番号 | 方法 | 合格条件 |
|---|---|---|
| 実機01 | 監督の実機手順 | 監督のユーザーから `sudo -n` で設置済み起動係が受注者として動く。追加した規則の許可が起動係だけであることを確認し、未知操作は起動係で拒否される。 |
| 実機02 | 監督の実機手順 | **Issue 1 6.7 作業ツリー。** 受注者から直接、試験用本線の作業ツリーにファイルを作る操作が権限拒否になる。 |
| 実機03 | 監督の実機手順 | **Issue 1 6.7 .git。** 同じく本線の `.git/refs/heads/` の下にファイルを作る操作が権限拒否になる。 |
| 実機04 | 監督の実機手順 | **Issue 1 6.7 push。** 受注者のクローンから、実在するコミットを未作成の試験用参照へ `origin` 経由で push すると、書込み権限の理由で失敗し、本線に参照が増えない。 |
| 実機05 | 監督の実機手順 | **Issue 1 6.7 fetch。** 監督が試験用本線で先頭を進め、受注者がクローン内から本線の場所を指定して直接 fetch すると、新しいコミットを取得できる。必要な `safe.directory` はその呼出しだけに付ける。 |
| 実機06 | 監督の実機手順 | 別ユーザー間で `--no-local` と呼出し単位の `safe.directory` を併用した clone が成功する。オブジェクトが受注者所有で、本線と inode を共有せず、全体の Git 設定を変えない。納品コミット作成時に作業クローンへ仕込んだ `reference-transaction` フックの印が付かない。監督の取込みで専用参照が納品ハッシュを指し、基底と作業ブランチは動かない。 |
| 実機07 | 監督の実機手順 | sudo 越しに受注者で起動した試験用の親と子が同じ PGID に属し、返された開始時刻による `killProcessGroup` で双方が消え、残数0を確認できる。 |
| 実機08 | 監督の実機手順 | claude が受注者の認証で非対話起動し、試験用の変更をコミットして正常終了する。初回失敗後に成功しても両方の結果を出す。 |
| 実機09 | 監督の実機手順 | codex が受注者の認証で非対話起動し、試験用の変更をコミットして正常終了する。 |
| 実機10 | 監督の実機手順 | copilot が受注者の認証で非対話起動し、試験用の変更をコミットして正常終了する。 |
| 実機11 | 監督の実機手順 | agy が受注者の認証で非対話起動し、試験用の変更をコミットして正常終了する。 |

## 7. 取決めへの申し送り【設計案】

| 事項 | 本書の扱いと申し送り |
|---|---|
| `fetchDelivery` の成功応答 | Issue 2 D-3 の決定により、成功結果に親の配列と末尾行を足す（型の書換えは Issue 2 の PR）。Issue 2 が申告ハッシュと作業番号を保持して照合する。 |
| CLI の依頼文 | Claude・Copilot の起動を組み立てる Issue 2 は、`-p` の値が `-` で始まらない固定の見出しを付ける。 |
| `already_existed` と台帳の関係 | 起動係は先頭のコミットが同じ要求から作られた条件だけを判定する。台帳での未記録と再送はハブが元の申告値・納品 ID を保って照合する。 |
| `launch-cli` の途中の故障と終了確認 | `started` の後の制御エラーを表すフレームがない。終端なしを `internal` とし、ハブに記録済みの識別値があれば終了を依頼する。`killed` と `remaining>0` はあり得るので、完了の判断には残数を必ず使う。 |
| `pg_started_at` の精度 | OS の値をそのまま返せる型である。macOS の `ps` は秒単位で、分離したセッション・先頭が消えた残存グループまで同じ手順で安全に終了させる証拠は得られない。 |
| 作業クローンと設定ファイルの片付け | 使用済みの接続設定は3.4節3番に従う。残った設定と作業クローンの回収は監督の手順に回す。再起動時のクローンは8節で決める。 |
| 検査とログ | `RunChecksResult.checkout_path` は消去後も実行時パスとして返る。`CheckCommandResult` に未実行や書換えの理由欄がないため、理由を出力のログに入れ、未実行は `ok=false, exit_code=null` とする。検査ログ保存を担う `runChecksAndSaveLogs` は Issue 3 の組立て口で、台帳の接ぎ口は増やさない。 |
| 試行時の完了材料 | `MergeEvidence` に作業ブランチの欠落・先頭自体の欄がないため `branchHead` を併用する。squash や早送りを完全に同定できる証拠や、Git 以外の主体証明は今の取決めの範囲外。 |
| パス、設定、ユーザー | `RelPath` だけではリンク・許可先・対象外の領域を識別できないので操作で検査する。`HubConfig.worker_user` は変更できる型だが、この設置の実行対象は `noraneko-worker`。Issue 1 6.1 の設定の所有方針は監督の確認後に揃える。 |

## 8. 監督の判断と先送り【設計案】

### 8.1 判断を要する点

| 項目 | 選択肢と影響 |
|---|---|
| Issue 2 D-2　再起動時のクローン | **決定（Issue 2 の設計承認、監督）：再起動のたびに新しいクローンを作る。** 同期の操作は足さず、起動係は8操作のままとする。前回のクローンは参照用に残り、未納品の変更の引継ぎは監督が扱う。 |
| Issue 2 D-3　納品取込みの型 | **決定（Issue 2 の設計承認、監督）：`fetchDelivery` の成功結果に、納品コミットの親の配列と末尾行を足す。同じ専用参照に同じコミットが既にあれば成功とする。** `src/contracts/` の書換えは Issue 2 の PR が行う。Issue 3 はその型で実装し、`verifyDeliveryCommit` は作らない。項目名は Issue 2 の PR の `src/contracts/ports.ts` を正とする。 |
| 製造の起点 | **推す案：Issue 2 の PR が `main` に入った後、その `main` を Issue 3 のブランチへ取り込んでから製造する。** `fetchDelivery` 以外（起動係8操作、設置手順）は取決めの変更に依らないため、Issue 2 のマージ前に先へ進めてよい。代案は同じ形の型を手元に置いて後で合わせる形だが、`src/contracts/` を二重に持つことになり、食い違いの元になるため採らない。 |
| Issue 2 D-1　Q5 の範囲拡大 | Issue 2・3・4 の3本で `test/contracts/layout.test.ts` を揃える。Issue 1 のファイルの存在と、追加先が許可フォルダであることを検査する。Issue 3 が許す追加先は `src/launcher/`、`src/hubgit/`、`test/launcher/`、`test/hubgit/` のみ。Issue 1 の依存検査 A-8 は保つ。監督が範囲拡大を承認してから変更する。 |
| 設置と結合 | 3.1・3.2節の設置方法と許可値、固定の4CLI別引数検証（Q2 の設定に置く範囲の見直し）、AGY の権限確認省略の可否、4.3節のログ保存の呼出しを確認する。 |

### 8.2 先送りする点

CLI の独自設定の遮断、認証・利用枠の自動判定、クローンの自動破棄・復旧、グループを離れた子孫の追跡、GitHub 運用と手動完了、分担・子チケット・短縮ルート、秘密情報の検査、共通部品の配布、launchd と再起動直後の運用。チケットの通し確認は Issue 5。

監督の設計承認を受けた後に製造へ進む。
