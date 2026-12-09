#!/bin/bash
# のらねこ建設 実機確認 DQ-10：所有者が違う作業クローンでの納品コミットと取込み
# 監督のユーザーで実行する。sudo で noraneko-worker に切り替える操作を含む（パスワードを聞かれる）。
# 内容を読んでから実行すること。/Users/Shared/noraneko-dq10 を作る（終わったら消してよい）。
#   bash cross-user.sh
set -u
W=noraneko-worker
BASE=/Users/Shared/noraneko-dq10
[ "$(whoami)" = "$W" ] && { echo "監督のユーザーで実行してください"; exit 1; }
id "$W" >/dev/null 2>&1 || { echo "$W ユーザーがありません"; exit 1; }
FAIL=0; ok(){ echo "OK   $1"; }; ng(){ echo "NG   $1"; FAIL=1; }; note(){ echo "記録 $1"; }
G()  { git -c user.name=hub -c user.email=hub@localhost -c commit.gpgsign=false "$@"; }
# 起動係の代わり：-i なし、環境を渡さず、受注者のユーザーで git を呼ぶ
WG() { sudo -n -u "$W" -H env -i PATH=/usr/bin:/bin HOME="/Users/$W" git -c user.name=worker -c user.email=worker@localhost -c commit.gpgsign=false "$@"; }

sudo -v || exit 1
sudo rm -rf "$BASE"; sudo mkdir -p "$BASE"; sudo chown "$(whoami)" "$BASE"; chmod 755 "$BASE"
cd "$BASE" || exit 1
G init -q -b main hub && (cd hub && echo base > a.txt && G add . && G commit -q -m "初期")
chmod -R go-w hub
sudo mkdir work && sudo chown "$W" work && sudo chmod 755 work
# 受注者のユーザーが、監督の所有するリポジトリから clone する。通らなければ、呼出しごとの指定を順に試す
WENV() { sudo -n -u "$W" -H env -i PATH=/usr/bin:/bin HOME="/Users/$W" "$@"; }
CL=""
if WG clone -q --no-hardlinks "$BASE/hub" "$BASE/work" 2>clone.err; then CL="追加の設定なし"
else
  note "X1 追加の設定なしの clone は失敗：$(head -1 clone.err)"
  sudo rm -rf "$BASE/work"; sudo mkdir work; sudo chown "$W" work
  if WG -c "safe.directory=$BASE/hub/.git" -c "safe.directory=$BASE/hub" clone -q --no-hardlinks "$BASE/hub" "$BASE/work" 2>clone2.err; then CL="-c safe.directory"
  else
    note "X1a -c safe.directory でも失敗：$(head -1 clone2.err)"
    sudo rm -rf "$BASE/work"; sudo mkdir work; sudo chown "$W" work
    if WENV GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$BASE/hub/.git" GIT_CONFIG_KEY_1=safe.directory GIT_CONFIG_VALUE_1="$BASE/hub" git clone -q --no-hardlinks "$BASE/hub" "$BASE/work" 2>clone3.err; then CL="環境変数の safe.directory"
    else
      note "X1b 環境変数の safe.directory でも失敗：$(head -1 clone3.err)"
      sudo rm -rf "$BASE/work"; sudo mkdir work; sudo chown "$W" work
      # 逆向き：監督が clone して、所有者を受注者へ移す（導入時に起動係が行う形の代わり）
      sudo rm -rf "$BASE/work"; G clone -q --no-hardlinks "$BASE/hub" "$BASE/work" && sudo chown -R "$W" "$BASE/work" && CL="監督が clone して所有者を移す"
    fi
  fi
fi
[ -n "$CL" ] && ok "X1 作業クローンを作れた（方法：${CL}）" || { ng "X1 どの方法でも作業クローンを作れない"; exit 1; }
WG -C "$BASE/work" checkout -q -b ticket/T-1
sudo -n -u "$W" sh -c "echo one >> '$BASE/work/a.txt'"
WG -C "$BASE/work" commit -q -am "作業1" && ok "X2 受注者のユーザーでコミットできた" || ng "X2 コミット失敗"
TIP=$(WG -C "$BASE/work" rev-parse HEAD)
TREE=$(WG -C "$BASE/work" rev-parse "$TIP^{tree}")
DELIV=$(printf '納品 作業番号 1\n\nNoraneko-Ticket: T-1\n' | WG -C "$BASE/work" commit-tree "$TREE" -p "$TIP")
WG -C "$BASE/work" update-ref refs/heads/ticket/T-1 "$DELIV" "$TIP" && ok "X3 受注者のユーザーで納品コミットを作った" || ng "X3 納品コミット失敗"

# 監督（ハブ）が、所有者の違うクローンを読む
if git -C "$BASE/work" rev-parse HEAD >/dev/null 2>rp.err; then note "X4 所有者が違うクローンで git -C が通った（safe.directory の設定が既にある可能性）"
else note "X4 所有者が違うクローンで git -C は拒否された：$(head -1 rp.err)"; fi

PRE=$(sudo find "$BASE/work" -user "$(whoami)" 2>/dev/null | wc -l | tr -d ' ')
[ "$PRE" = "0" ] && ok "X4a --no-hardlinks の clone の後、作業クローンに監督の所有するファイルはない" || ng "X4a clone の直後に、監督の所有するファイルが ${PRE} 件ある（ハードリンク）"
cd hub
if G fetch -q --no-tags "$BASE/work" "$DELIV:refs/noraneko/delivery/T-1/1" 2>../fetch.err; then ok "X5 追加の設定なしで、ハッシュ指定の fetch が通った"
else
  note "X5 追加の設定なしの fetch は失敗：$(head -2 ../fetch.err | tr '\n' ' ')"
  # 全体の設定を変えず、この呼出しだけに safe.directory を渡す
  if G -c "safe.directory=$BASE/work" fetch -q --no-tags "$BASE/work" "$DELIV:refs/noraneko/delivery/T-1/1" 2>../fetch2.err; then ok "X5a 呼出しごとの -c safe.directory で fetch が通った"
  elif GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$BASE/work" G fetch -q --no-tags "$BASE/work" "$DELIV:refs/noraneko/delivery/T-1/1" 2>../fetch3.err; then ok "X5b 環境変数で渡した safe.directory で fetch が通った"
  else ng "X5 呼出しごとの指定でも fetch できない：$(head -2 ../fetch3.err | tr '\n' ' ')"; fi
fi
[ "$(git rev-parse -q --verify refs/noraneko/delivery/T-1/1)" = "$DELIV" ] && ok "X6 取り込んだハッシュは納品コミットと同じ" || ng "X6 取り込めていない"

# 受注者のユーザーは、ハブのリポジトリを書き換えられない
sudo -n -u "$W" sh -c "echo x >> '$BASE/hub/.git/HEAD'" 2>/dev/null && ng "X7 受注者のユーザーがハブの .git に書けた" || ok "X7 受注者のユーザーはハブの .git に書けない"
# ハブの fetch の後、作業クローンの中に監督の所有するファイルができていないか
LEFT=$(sudo find "$BASE/work" -user "$(whoami)" 2>/dev/null | head -5)
[ -z "$LEFT" ] && ok "X8 作業クローンの中に、監督の所有するファイルはできていない" || ng "X8 監督の所有するファイルができた：$LEFT"

echo; [ $FAIL -eq 0 ] && echo "結果：全て期待どおり" || echo "結果：期待と違うものがある"
echo "片付け： sudo rm -rf $BASE"
exit $FAIL
