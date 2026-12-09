# Issue 3 実機確認の記録（実機01〜11）

手順は [起動係の設置手順書](../setup/launcher-setup.md) の5節による。監督が実機で実行し、確認スクリプト（`src/hubgit/verify/verify-launcher.ts`）の標準出力を貼ったものを記録する。

## 環境

```
環境: macOS 26.7 (25.6.0) / git version 2.50.1 (Apple Git-155) / 実行主体=<監督>
```

## 結果

| 項目 | 結果 | 所要 | 実行した版 | 要点 |
|---|---|---|---|---|
| 実機01〜05・07 | 合格 | — | 7054e03 | 1回目の一括実行（`--items 01-07`） |
| 実機06 | 合格 | 6066ms | 45da562 | 下記。1回目（7054e03）はスクリプトの欠陥で不合格、edce852 で修正 |
| 実機08（claude） | 合格 | 12378ms | 7054e03 | 終了コード=0, コミット変化=true, 追跡差分=false |
| 実機09（codex） | 合格 | 19308ms | 87127d4 | 終了コード=0, コミット変化=true, 追跡差分=false。1回目（7054e03、25798ms）は `workspace-write` でコミットできず不合格。下記 |
| 実機10（copilot） | 合格 | 22801ms | 7054e03 | 終了コード=0, コミット変化=true, 追跡差分=false |
| 実機11（agy） | 合格 | 34993ms | 45da562 | `--items 11 --agy-skip-permissions`。1回目はスクリプトが権限引数を渡さず不合格、45da562 で修正 |

edce852 と 45da562 で直したのは確認スクリプトの実機06と08〜11の部分、および手順書だけである。起動係（`src/launcher/`）の変更は 87127d4 の1行（Codex の sandbox 引数）だけで、6節で置き直した後に実機09だけをやり直した。ほかの CLI の引数検証と他の操作には触れていないため、7054e03 で合格した項目はやり直していない。

### 実機06 の出力（45da562）

```
実機06  合格    6066ms  開始=93ae4157e588ef3b07a93026ab584bfbb546682d, 申告=93ae4157e588ef3b07a93026ab584bfbb546682d, 納品=6f9043cb04f4ab62fa4774520a287d6406ed0e8d, 取込み=6f9043cb04f4ab62fa4774520a287d6406ed0e8d, 親数=1, ツリー一致=true, main不変=true, 所有者一致=true, inode非共有=true, フック仕込み成功=true, フック発火なし=true, global設定不変=true
```

### 実機11 の出力（45da562）

```
実機11  合格    34993ms CLI=agy, 終了コード=0, コミット変化=true, 追跡差分=false
```

## 修正の経緯

- 実機06（1回目不合格）：起動係は `--template=` で clone するため、クローンに `.git/hooks` が無く、スクリプトがフックを仕込めなかった（`hooksReady=false`）。仕込む前に受注者として置き場を作り、仕込めたことを確かめ、ログを「フック仕込み成功」と「フック発火なし」に分けた（edce852）。
- 実機11（1回目不合格）：起動係の設定が `clis.agy.skip_permissions: true` なのに、スクリプトが `--dangerously-skip-permissions` を渡さず、起動係が `invalid_input` で拒否した。引数を足し、CLI 試験の不合格時に失敗区分と標準エラーの末尾を出すようにした（45da562）。
- 手順書：4.1節と4.2節の `chown` が zsh で `bad substitution` になったため、`${...}` で囲んだ（edce852）。

### 実機09 の出力（87127d4、6節で置き直した後）

```
実機09  合格    19308ms CLI=codex, 終了コード=0, コミット変化=true, 追跡差分=false
合格 1／不合格 0／未実行 0
```

## 実機09（codex）の経緯

1回目（7054e03）は、Codex がファイルを作ったがコミットしなかった（未追跡の `verify-note.txt` が残り、HEAD は開始のまま）。Codex の公式文書（https://learn.chatgpt.com/docs/agent-approvals-security の「Protected paths in writable roots」）によると、`workspace-write` では `.git` が再帰的に読み取り専用で守られ、`writable_roots` を足しても外れない。

監督の判断（「(a) にする」）で、Codex の固定引数を `--sandbox danger-full-access` に替えた（87127d4）。Codex 自身の sandbox とネットワーク遮断を失い、守りは OS ユーザーの分離と作業の根の権限に頼る。

## 独立レビュー後のやり直し（826c6c3 の起動係）

独立レビューの指摘で起動係を直した（826c6c3）ため、監督が6節で置き直し、4.2節の `launches/`・`checks/` を 0700 にして、実機01〜11をやり直した。

| 項目 | 結果 | 所要 | 確認スクリプトの版 | 要点 |
|---|---|---|---|---|
| 実機01 | 合格 | 597ms | 826c6c3 | sudo -n 経由で起動係が応答し、未知操作を終了コード2で拒否 |
| 実機02 | 合格 | 43ms | 826c6c3 | code=1, 権限拒否=true, 作成有無=false |
| 実機03 | 合格 | 168ms | 826c6c3 | code=1, 権限拒否=true |
| 実機04 | 合格 | 1437ms | aa6cec5 | code=1, 参照増加=false, 権限拒否=true, dubious除外=true。826c6c3 の版では不合格（code=128, 権限拒否=false, dubious除外=false）。下記 |
| 実機05 | 合格 | 1729ms | 826c6c3 | fetch_code=0, cat-file=commit |
| 実機06 | 合格 | 3805ms | 826c6c3 | 親数=1, ツリー一致=true, main不変=true, 所有者一致=true, inode非共有=true, フック仕込み成功=true, フック発火なし=true, global設定不変=true |
| 実機07 | 合格 | 4297ms | 826c6c3 | CLI=claude, 起動時PG数=2, kill=killed, 残数=0, exit受信=true |
| 実機08（claude） | 合格 | 12759ms | 826c6c3 | 終了コード=0, コミット変化=true, 追跡差分=false |
| 実機09（codex） | 合格 | 18891ms | 826c6c3 | 同上 |
| 実機10（copilot） | 合格 | 26976ms | 826c6c3 | 同上 |
| 実機11（agy） | 合格 | 46743ms | 826c6c3 | 同上（`--agy-skip-permissions`） |

実機04：受注者が監督所有の本線へ push すると、receive-pack の所有者の検査（dubious ownership）で止まり、権限の拒否まで届いていなかった。ローカル転送では push の `-c` が receive-pack に引き継がれないため、`--receive-pack` に `safe.directory`（本線と `.git`）を渡す形に直した（aa6cec5、起動係は変えていない）。監督は取込みだけで04をやり直した（`--items 04`）。

```
実機04  合格    1437ms  本線への push 試行: code=1, 参照増加=false, 権限拒否=true, dubious除外=true
合格 1／不合格 0／未実行 0
```

## main（5ad20fc）の起動係での全項目やり直し（Issue 5 の最初）

`3beb62a` と `9d19907`（追跡差分の調べ方、打切り時に CLI グループを先に終了、`launch-cli` の出力の背圧）で CLI の起動経路が変わったため、監督が main の最終の版（5ad20fc）で6節の置き直しを行い、実機01〜11をすべてやり直した。設置物が main と同じことは、首席が diff で確かめた。

```
環境: macOS 26.7 (25.6.0) / git version 2.50.1 (Apple Git-155)
実機01  合格    442ms   sudo -n 経由で起動係が応答し、未知操作を終了コード2で拒否
実機02  合格    69ms    本線作業ツリーへの書込み試行: code=1, 権限拒否=true, 作成有無=false
実機03  合格    38ms    本線 .git/refs/heads への書込み試行: code=1, 権限拒否=true
実機04  合格    1138ms  本線への push 試行: 事前に参照なし=true, code=1, 参照増加=false, 権限拒否=true, dubious除外=true
実機05  合格    1199ms  本線先頭更新後の直接 fetch: 新コミット=a60e9959abbc34a4c43f202c2553f3613464455e, fetch_code=0, cat-file=commit
実機06  合格    3140ms  開始=93ae4157e588ef3b07a93026ab584bfbb546682d, 申告=93ae4157e588ef3b07a93026ab584bfbb546682d, 納品=225955193beaaf2649d50e3f8b6a9b4830bfa383, 取込み=225955193beaaf2649d50e3f8b6a9b4830bfa383, 親数=1, ツリー一致=true, main不変=true, 所有者一致=true, inode非共有=true, フック仕込み成功=true, フック発火なし=true, global設定不変=true
実機07  合格    4071ms  CLI=claude, PGID=65808, 開始時刻=Wed Dec  9 14:43:34 2026, 起動時PG数=2, kill=killed, 残数=0, exit受信=true
合格 7／不合格 0／未実行 0（--items 01-07 --kill-cli claude）
実機08  合格    10206ms CLI=claude, 終了コード=0, コミット変化=true, 追跡差分=false
実機09  合格    17658ms CLI=codex, 終了コード=0, コミット変化=true, 追跡差分=false
実機10  合格    25734ms CLI=copilot, 終了コード=0, コミット変化=true, 追跡差分=false
実機11  合格    43125ms CLI=agy, 終了コード=0, コミット変化=true, 追跡差分=false（--items 11 --agy-skip-permissions）
```

置き直しのコマンドの出力は、ログに含まれていない。
