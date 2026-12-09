# Issue 5 実機通し確認の記録（ひな形）

この記録は、Issue 5 の実機確認（M-01〜M-08）および自動試験（A-01〜A-08）の結果を残すためのひな形である。実機確認の実施時に各項目の空欄を埋めること。トークン・合言葉・Cookie・個人パスは記載しない。

## 1. 実施概要

| 項目 | 値 |
|---|---|
| 実施日 | （未実施） |
| 対象コミット | （未記入） |
| 試験番号 / 作業番号 | （未記入） |
| 実行主体 | 監督（OS ユーザー）、設計（Codex）、製造（AGY）、検収（Copilot） |
| 差し戻しの有無 | （未記入。自然な不合格が起きなかった場合は「未発生」と記載し、A-06 の結果を参照する） |

## 2. 実行環境と各製品の版・モデル

4 CLI の版は、手順書 1.2 節で起動係の設定にある実行ファイルを受注者として `--version` で呼んだ表示（`<CLI>: <版>` の1行）の値を書く。統括の Claude Code は、監督の `claude --version` の表示を書く。

| 対象 | 版 | 指定モデル / 確認状況 |
|---|---|---|
| OS | （未記入） | - |
| Node.js | （未記入） | - |
| Git | （未記入） | - |
| Claude Code（統括） | （未記入） | 既定のモデル（対話セッション） |
| Codex（設計） | （未記入） | 既定のモデル（`default`） |
| AGY（製造） | （未記入） | 既定のモデル（`default`） |
| Copilot（検収） | （未記入） | `NRKAZClaudeWorkers/claude-opus-5-5`（実機10モデル指定つきで確認済み） |

※ モデル指定つきの実機10（M-08）で確認した正確な指定名（推論の強さを表す末尾があれば含む）：`NRKAZClaudeWorkers/claude-opus-5-5`（末尾なし）

## 3. 実機確認項目（M-01〜M-08）

| 番号 | 期待 | 観測（数値・状態・終了区分等） | 所要時間 | 証拠の参照（秘密なし） | 判定 |
|---|---|---|---|---|---|
| M-01 | 通常ルートが 4 CLI で完了し、掲示板・台帳（納品ID・検査対象・検収対象・独立性判定）・Git 照合が一致する | （未記入） | （未記入） | （未記入） | 未検証 |
| M-02 | 試験用本線で実機02〜04を実行し、受注者の書込み・push が OS に拒否される | （未記入） | （未記入） | （未記入） | 未検証 |
| M-03 | 設計承認前の未認証 POST が HTTP 401 で拒否され、前後の承認件数・状態が不変である | （未記入） | （未記入） | （未記入） | 未検証 |
| M-04 | 実 HTTP MCP で製造トークンの `submit_verdict` が `forbidden`（`role_forbidden`）で拒否される | （未記入） | （未記入） | （自動試験 `Issue5-M-04` 又は実機結果） | 未検証 |
| M-05 | ハブ停止後に読取り専用で `verifyApprovalChain` を実行し、`ok: true` かつ設計承認・合格判定の記録番号が検証対象に含まれる | （未記入） | （未記入） | （未記入） | 未検証 |
| M-06 | 承認成立後の同一本文・同一 `idempotency_key` 再送で同じ承認記録 1 件が返る | （未記入） | （未記入） | （未記入） | 未検証 |
| M-07 | 停止後に待受け・起動グループが残らず、終了確認済み起動の接続設定（AGY クローン内を含む）と `brief.json` が削除される | （未記入） | （未記入） | （未記入） | 未検証 |
| M-08 | `--copilot-model "$NRK_COPILOT_MODEL"` つきで実機10が合格する | CLI=copilot, モデル=NRKAZClaudeWorkers/claude-opus-5-5, 終了コード=0, コミット変化=true, 追跡差分=false。合格 1／不合格 0／未実行 0 | 12823ms | 下の「M-08 の出力と経緯」 | 合格 |

### M-08 の出力と経緯

```
環境: macOS 26.7 (25.6.0) / git version 2.50.1 (Apple Git-155) / 実行主体=<監督>
実機10  合格    12823ms CLI=copilot, モデル=NRKAZClaudeWorkers/claude-opus-5-5, 終了コード=0, コミット変化=true, 追跡差分=false
合格 1／不合格 0／未実行 0
```

- 1回目（`NRKCopilotWorkers/claude-opus-5-5`）は不合格（4232ms、終了コード=1）。標準エラーの末尾は、Copilot の構成が未知の接続先を参照している、という趣旨だった。原因は Copilot 側の構成（接続先の名前の先頭に空白）で、のらねこのコードと起動係の設定には関係しない。
- 監督が Copilot の構成を直し、Azure の Claude の接続先が別だったため、指定名を `NRKAZClaudeWorkers/claude-opus-5-5` に改めた。接続先 URL の末尾 `/v1/messages` を監督が削って合格した。
- 起動係の設定への追記（`brief.json`、Copilot の `models`、`check_executables`、`repositories`）は、手順書 2.3 節の Node の1行で監督が行った。
- Copilot の構成ファイル（API 鍵を含む）は、統括・首席とも読んでいない。この記録にも鍵は書かない。

## 4. 自動試験（A-01〜A-08）

| 番号 | 実行コマンド | 結果・観測 | 判定 |
|---|---|---|---|
| A-01 | `npm run check`（typecheck / lint / test） | （未記入） | 未検証 |
| A-02 | `node --test --test-name-pattern=Issue5-A-02 test/hub/e2e.test.ts` | （未記入） | 未検証 |
| A-03 | `node --test --test-name-pattern=Issue5-A-03 test/hub/e2e.test.ts` | （未記入） | 未検証 |
| A-04 | `node --test --test-name-pattern=Issue5-A-04 test/hub/e2e.test.ts` | （未記入） | 未検証 |
| A-05 | `node --test --test-name-pattern=Issue5-A-05 test/hub/e2e.test.ts` | （未記入） | 未検証 |
| A-06 | `node --test --test-name-pattern=Issue5-A-06 test/hub/e2e.test.ts` | （未記入） | 未検証 |
| A-07 | `git diff --check` および固定パス検索 | （未記入） | 未検証 |
| A-08 | `node --test --test-name-pattern=Issue5-A-08 test/hubgit/hubgit.test.ts` | （未記入） | 未検証 |

## 5. 再試験と関連 Issue

- **再試験の記録**：（未記入）
- **関連 Issue・見送り事項**：
  - Issue 3 の 1c（`started` 前の出力が背圧の集計に入らない）：監督の決定により本 Issue では見送り（別 Issue 送り）。
  - Copilot の API 鍵が受注者側の構成ファイルに直接書かれている点：運用開始までの課題として先送り。鍵の読出し・転記・記録は行わない。
