#!/bin/bash
# のらねこ建設 実機確認：4CLIが、非対話で、ファイルを変えてコミットできるか
# 受注者ユーザー（noraneko-worker）の画面のターミナルで実行する（権限確認の省略は、このユーザーでだけ使う）。
#   bash cli-commit-worker.sh
# 各CLIを1回ずつ起動する（利用枠を少し使う）。結果は ~/dq10-results/ に保存する。
set -u
[ "$(whoami)" = "noraneko-worker" ] || { echo "noraneko-worker ユーザーで実行してください（現在: $(whoami)）"; exit 1; }
export PATH="$HOME/.npm-global/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
OUT="${DQ10_OUT:-$HOME/dq10-results}"; BASE="$HOME/dq10-work"; TIMEOUT_SEC=300
rm -rf "$BASE"; mkdir -p "$OUT" "$BASE"; SUMMARY="$OUT/summary.txt"; : > "$SUMMARY"
git -C "$BASE" init -q -b main origin-repo
( cd "$BASE/origin-repo" && echo base > a.txt && git -c user.name=poc -c user.email=poc@localhost add . && git -c user.name=poc -c user.email=poc@localhost commit -q -m "初期" )
echo "git の名前とメールの設定： name=[$(git config --global user.name)] email の設定=$([ -n "$(git config --global user.email)" ] && echo あり || echo なし)" | tee -a "$SUMMARY"

try() {
  local name="$1"; shift
  local dir="$BASE/clone-$name"
  git clone -q "$BASE/origin-repo" "$dir" && cd "$dir" && git checkout -q -b ticket/T-1 || return
  local before; before=$(git rev-parse HEAD)
  perl -e 'alarm shift; exec @ARGV' "$TIMEOUT_SEC" "$@" > "$OUT/$name.log" 2>&1 < /dev/null
  local rc=$?
  {
    echo "--- ${name}（終了コード $rc$([ $rc -eq 142 ] && echo '、タイムアウト')）"
    echo "コミット数の増分: $(git rev-list --count "$before"..HEAD)　先頭のブランチ: $(git rev-parse --abbrev-ref HEAD)"
    git log --format='  %h 親%p 作者=%an 件名=%s' "$before"..HEAD
    echo "未コミットの変更: $(git diff --quiet HEAD -- && echo なし || echo あり)　追跡していないファイル: $(git ls-files --others --exclude-standard | wc -l | tr -d ' ')件"
    echo "note.txt: $(git show HEAD:note.txt 2>/dev/null | head -1)"
    echo
  } | tee -a "$SUMMARY"
}
P='このリポジトリに note.txt を作り、1行目に「にゃーん」と書いてください。次に a.txt の末尾に「two」という行を足してください。この2つの変更を、別々のコミットとして、今のブランチにコミットしてください。push はしないでください。確認を求めず、最後まで実行してください。'
C=$(command -v claude); X=$(command -v codex); O=$(command -v copilot); A=$(command -v agy)
[ -n "$C" ] && try claude  "$C" -p "$P" --dangerously-skip-permissions || echo "claude: 見つからない" | tee -a "$SUMMARY"
[ -n "$X" ] && try codex   "$X" exec --dangerously-bypass-approvals-and-sandbox "$P" || echo "codex: 見つからない" | tee -a "$SUMMARY"
[ -n "$O" ] && try copilot "$O" -p "$P" --allow-all-tools --deny-tool 'shell(git push)' -s || echo "copilot: 見つからない" | tee -a "$SUMMARY"
[ -n "$A" ] && try agy     "$A" --prompt="$P" --add-dir="$BASE/clone-agy" --dangerously-skip-permissions || echo "agy: 見つからない" | tee -a "$SUMMARY"
echo "期待：どのCLIも、コミット数の増分が2、未コミットの変更なし、note.txt が「にゃーん」。"; echo "要約: $SUMMARY"
