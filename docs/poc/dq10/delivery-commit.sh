#!/bin/bash
# のらねこ建設 実機確認 DQ-10：納品コミットを作り、ハブがハッシュ指定で取り込む流れ（Git だけ。CLIは使わない）
# 1人のユーザーで実行できる。所有者が違う場合の確認は cross-user.sh で行う。
#   bash delivery-commit.sh [作業用の空ディレクトリ]
# 終了コード：全て期待どおりなら 0、1つでも違えば 1。
set -u
BASE="${1:-$(mktemp -d)}"
mkdir -p "$BASE"; cd "$BASE" || exit 1
G() { git -c user.name=poc -c user.email=poc@localhost -c commit.gpgsign=false "$@"; }
FAIL=0
ok()  { echo "OK   $1"; }
ng()  { echo "NG   $1"; FAIL=1; }
note(){ echo "記録 $1"; }
echo "git: $(git --version)　場所: $BASE"

# 準備：本線（ハブ側）と、作業クローン
G init -q -b main hub && cd hub
echo base > a.txt; G add . && G commit -q -m "初期"
START=$(git rev-parse HEAD)
cd .. && G clone -q hub work && cd work
G checkout -q -b ticket/T-1

# 担当の作業：2回コミットする
echo one >> a.txt; G commit -q -am "作業1"
echo two > b.txt;  G add b.txt; G commit -q -m "作業2"
TIP=$(git rev-parse HEAD)

# ---- T1：追跡ファイルに未コミットの変更があれば見分けられる ----
echo dirty >> a.txt
if git diff --quiet HEAD -- ; then ng "T1 未コミットの変更を見分けられない"; else ok "T1 未コミットの変更（作業ツリー）を見分けた"; fi
G add a.txt
if git diff --quiet HEAD -- ; then ng "T1b ステージ済みの変更を見分けられない"; else ok "T1b ステージ済みの変更も git diff HEAD で見分けた"; fi
G reset -q --hard HEAD
echo untracked > c.tmp
if git diff --quiet HEAD -- ; then ok "T1c 追跡していないファイルだけなら変更なしと判定した"; else ng "T1c 追跡していないファイルで変更ありと判定した"; fi

# ---- T2：作業ツリーとインデックスに触れずに、親1つ・同じツリーの納品コミットを作る ----
BEFORE=$(git status --porcelain=v1; ls -la; stat -f '%m' a.txt b.txt .git/index)
TREE=$(git rev-parse "$TIP^{tree}")
DELIV=$(printf '納品 作業番号 1\n\nNoraneko-Ticket: T-1\n' | G commit-tree "$TREE" -p "$TIP")
# 先頭が申告のままの場合だけ進める（比較して更新）
if G update-ref -m "納品" refs/heads/ticket/T-1 "$DELIV" "$TIP"; then ok "T2 先頭＝申告のときだけブランチを進めた"; else ng "T2 update-ref が失敗"; fi
AFTER=$(git status --porcelain=v1; ls -la; stat -f '%m' a.txt b.txt .git/index)
[ "$BEFORE" = "$AFTER" ] && ok "T2a 作業ツリーとインデックスは変わっていない" || ng "T2a 作業ツリーかインデックスが変わった"
[ "$(git rev-list --parents -n1 "$DELIV" | wc -w | tr -d ' ')" = "2" ] && ok "T2b 親は1つ" || ng "T2b 親が1つでない"
[ "$(git rev-parse "$DELIV^{tree}")" = "$TREE" ] && ok "T2c ツリーは対象コミットと同じ" || ng "T2c ツリーが違う"
git diff --quiet HEAD -- && ok "T2d 納品コミットの後も変更なしの判定" || ng "T2d 納品コミットの後に差分が出た"
git log -1 --format=%B "$DELIV" | git interpret-trailers --parse | grep -q '^Noraneko-Ticket: T-1$' && ok "T2e 末尾の Noraneko-Ticket を読めた" || ng "T2e 末尾の行を読めない"

# ---- T3：申告と先頭が違えば進めない ----
if G update-ref refs/heads/ticket/T-1 "$DELIV" "$START" 2>/dev/null; then ng "T3 先頭が申告と違うのに進んだ"; else ok "T3 先頭が申告と違えば update-ref が拒否した"; fi

# ---- T4：ハブがハッシュを指定して、専用参照へ取り込む ----
cd ../hub
if G fetch -q --no-tags ../work "$DELIV:refs/noraneko/delivery/T-1/1" 2>fetch.err; then
  [ "$(git rev-parse refs/noraneko/delivery/T-1/1)" = "$DELIV" ] && ok "T4 ハッシュ指定で専用参照へ取り込んだ" || ng "T4 取り込んだ参照のハッシュが違う"
else ng "T4 ハッシュ指定の fetch が失敗：$(cat fetch.err)"; fi
[ "$(git rev-parse main)" = "$START" ] && ok "T4a 本線は動いていない" || ng "T4a 本線が動いた"
git branch --list 'ticket/*' | grep -q . && ng "T4b ハブにブランチができた" || ok "T4b ハブにブランチはできていない"

# ---- T5：どの参照からも指されていないコミットをハッシュで取れるか（記録だけ） ----
cd ../work
ORPHAN=$(printf '参照なし\n' | G commit-tree "$TREE" -p "$DELIV")
cd ../hub
if G fetch -q --no-tags ../work "$ORPHAN:refs/noraneko/test/orphan" 2>fetch.err; then note "T5 参照のないコミットもハッシュ指定で取れた（取込みは参照の有無に頼れない）"
else note "T5 参照のないコミットはハッシュ指定で取れなかった：$(head -1 fetch.err)"; fi

# ---- T6：作業クローンのフックが、ハブの fetch で動かないか ----
cd ../work
mkdir -p .git/hooks
for h in pre-commit post-commit reference-transaction post-checkout pre-auto-gc; do printf '#!/bin/sh\necho "$0" >> "%s/hook-fired.log"\n' "$BASE" > ".git/hooks/$h"; chmod +x ".git/hooks/$h"; done
rm -f "$BASE/hook-fired.log"
T6=$(printf 'フック確認\n' | G commit-tree "$TREE" -p "$DELIV")
G update-ref refs/heads/ticket/T-1 "$T6" "$DELIV"
if [ -s "$BASE/hook-fired.log" ]; then note "T6a 納品コミットの作成で、作業クローンのフックが動いた：$(sort -u "$BASE/hook-fired.log" | xargs -n1 basename | tr '\n' ' ')"; else ok "T6a commit-tree と update-ref では作業クローンのフックは動かない"; fi
rm -f "$BASE/hook-fired.log"
cd ../hub
G fetch -q --no-tags ../work "$T6:refs/noraneko/delivery/T-1/2" 2>fetch.err || ng "T6 fetch が失敗：$(cat fetch.err)"
if [ -s "$BASE/hook-fired.log" ]; then ng "T6b ハブの fetch で、作業クローンのフックが動いた：$(sort -u "$BASE/hook-fired.log" | tr '\n' ' ')"; else ok "T6b ハブの fetch では作業クローンのフックは動かない"; fi

# ---- T7：同じ納品コミットをもう一度取り込んでも結果は同じ ----
G fetch -q --no-tags ../work "$T6:refs/noraneko/delivery/T-1/2" && [ "$(git rev-parse refs/noraneko/delivery/T-1/2)" = "$T6" ] && ok "T7 取込みのやり直しで結果は同じ" || ng "T7 やり直しで結果が変わった"

echo; [ $FAIL -eq 0 ] && echo "結果：全て期待どおり" || echo "結果：期待と違うものがある"
exit $FAIL
