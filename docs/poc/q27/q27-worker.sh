#!/bin/bash
# のらねこ建設 技術検証 Q-27（Streamable HTTP での4CLIのMCP呼出し）
# 受注者ユーザー（noraneko-worker）で実行する。先に監督のユーザーで q27-server.mjs を起動しておくこと。
#   bash q27-worker.sh [ポート番号] [対象のCLI...]
#   例: bash q27-worker.sh             4CLIすべて、ポート8765
#       bash q27-worker.sh 8765 codex  Codex だけをやり直す
#       bash q27-worker.sh 8765 preflight  CLIを起動せず、前提だけを確かめる
# 各CLIで次の3つを試す。
#   T1 正しい起動識別子で echo ツールを呼ぶ
#   T2 無効な起動識別子で echo ツールを呼ぶ（ハブが拒否し、ツールを呼べないのが正しい）
#   T3 slow_echo ツールで 75 秒待たせる（長く待つ呼出しを CLI が打ち切らないか）
# 起動識別子は、できるだけ「その起動1回限り」の渡し方で渡す（設定ファイルに残さない）。
# 結果は ~/q27-results/ に保存し、置き場所に results/ があればそこへも写す。

set -u

PORT="${1:-8765}"
shift 2>/dev/null || true
TARGETS="${*:-claude codex copilot agy}"
# 対象に preflight を指定すると、CLIを起動せずに前提（CLIの有無、サーバーへの到達、作業場所）だけを確かめる。

if [ "$(whoami)" != "noraneko-worker" ] && [ "$TARGETS" != "preflight" ]; then
  echo "noraneko-worker ユーザーで実行してください（現在: $(whoami)）"
  exit 1
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
URL="http://127.0.0.1:$PORT/mcp"
OUT="$HOME/q27-results"
WORK="$HOME/q27-work"
TIMEOUT_SEC=240
SLOW_SEC=75
mkdir -p "$OUT"
SUMMARY="$OUT/summary.txt"
: > "$SUMMARY"

export PATH="$HOME/.npm-global/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

say() { echo "$@" | tee -a "$SUMMARY"; }
find_cli() { command -v "$1" 2>/dev/null || echo ""; }
want() { case " $TARGETS " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }

CLAUDE="$(find_cli claude)"; CODEX="$(find_cli codex)"; COPILOT="$(find_cli copilot)"; AGY="$(find_cli agy)"

say "== 実行環境 =="
say "日時: $(date '+%Y-%m-%d %H:%M')　実行ユーザー: $(whoami)　対象: $TARGETS"
for pair in "claude:$CLAUDE" "codex:$CODEX" "copilot:$COPILOT" "agy:$AGY"; do
  name="${pair%%:*}"; path="${pair#*:}"
  if [ -n "$path" ]; then say "$name: $("$path" --version 2>&1 | head -1)"; else say "$name: 見つからない"; fi
done

# 検証サーバーへ届くかを先に確かめる（識別子なしで 401 が返れば届いている）
CODE="$(curl -s -o /dev/null -w '%{http_code}' -m 5 -X POST -H 'Content-Type: application/json' -d '{}' "$URL")"
if [ "$CODE" != "401" ]; then
  say "検証サーバー $URL に届かない（応答コード: $CODE）。監督のユーザーで q27-server.mjs を起動してからやり直してください。"
  exit 1
fi
say "検証サーバー: $URL に届いた（識別子なしの要求は 401 で拒否された）"
say ""

# 作業場所（Codex は Git リポジトリの外では実行を拒否するため、空のリポジトリを作る）
if [ ! -d "$WORK/.git" ]; then
  mkdir -p "$WORK" && git -C "$WORK" init -q -b main
  printf '# Q-27 検証用\n' > "$WORK/README.md"
  git -C "$WORK" add . && git -C "$WORK" -c user.name=q27 -c user.email=q27@example.invalid commit -q -m "初期コミット"
fi
cd "$WORK" || exit 1

# タイムアウト付きで実行する（macOS 標準の perl を使う）
run() {
  local name="$1"; shift
  local log="$OUT/$name.log"
  echo "--- $name ---"
  local t0; t0=$(date +%s)
  perl -e 'alarm shift; exec @ARGV' "$TIMEOUT_SEC" "$@" > "$log" 2>&1 < /dev/null
  local rc=$?
  local sec=$(( $(date +%s) - t0 ))
  local note=""
  [ $rc -eq 142 ] && note="（タイムアウト ${TIMEOUT_SEC}秒）"
  {
    echo "[${name}] 終了コード: ${rc} ${note} 所要: ${sec}秒"
    tail -n 12 "$log" | cut -c1-600
    echo
  } | tee -a "$SUMMARY"
}

P1='hub サーバーの echo ツールに text「にゃーん」を渡し、返ってきた文字列をそのまま答えて。ツールが使えない場合や失敗した場合は、その旨とエラーの文面をそのまま答えて。ほかの作業はしないこと。'
P3="hub サーバーの slow_echo ツールに text「にゃーん」、seconds ${SLOW_SEC} を渡し、返ってきた文字列をそのまま答えて。ツールが失敗した場合は、やり直さずに、エラーの文面をそのまま答えて。ほかの作業はしないこと。"

mcp_json() {  # $1=ファイル $2=識別子 $3=追加のキー（Copilot は tools が要る。Claude Code は tools があると設定を無効として読み飛ばす）
  cat > "$1" <<JSON
{ "mcpServers": { "hub": { "type": "http", "url": "$URL", "headers": { "Authorization": "Bearer $2" }${3:-} } } }
JSON
}

# ---------- Claude Code：--mcp-config（起動ごとのファイル）で渡す ----------
if want claude && [ -n "$CLAUDE" ]; then
  say "== Claude Code（--mcp-config と --strict-mcp-config。設定には残さない） =="
  mcp_json "$OUT/mcp-claude-ok.json" "poc-claude"
  mcp_json "$OUT/mcp-claude-ng.json" "invalid-claude"
  CL=(--strict-mcp-config --allowedTools "mcp__hub__echo,mcp__hub__slow_echo" --output-format stream-json --verbose)
  run claude-T1 "$CLAUDE" -p "$P1" --mcp-config "$OUT/mcp-claude-ok.json" "${CL[@]}"
  run claude-T2 "$CLAUDE" -p "$P1" --mcp-config "$OUT/mcp-claude-ng.json" "${CL[@]}"
  run claude-T3 "$CLAUDE" -p "$P3" --mcp-config "$OUT/mcp-claude-ok.json" "${CL[@]}"
fi

# ---------- Codex：-c の上書きと環境変数で渡す ----------
if want codex && [ -n "$CODEX" ]; then
  say "== Codex（-c で mcp_servers を上書きし、識別子は環境変数で渡す。MCPツールの承認も -c で与える。config.toml には残さない） =="
  CX=(exec --sandbox workspace-write --json -c "mcp_servers.hub.url=\"$URL\"" -c 'mcp_servers.hub.bearer_token_env_var="NORANEKO_LAUNCH_ID"' -c 'mcp_servers.hub.default_tools_approval_mode="approve"')
  run codex-T1 env NORANEKO_LAUNCH_ID=poc-codex "$CODEX" "${CX[@]}" "$P1"
  run codex-T2 env NORANEKO_LAUNCH_ID=invalid-codex "$CODEX" "${CX[@]}" "$P1"
  run codex-T3 env NORANEKO_LAUNCH_ID=poc-codex "$CODEX" "${CX[@]}" "$P3"
  # 既定の待ち時間で打ち切られる場合に備え、待ち時間を延ばした版も試す
  run codex-T3b env NORANEKO_LAUNCH_ID=poc-codex-t3b "$CODEX" "${CX[@]}" -c 'mcp_servers.hub.tool_timeout_sec=300' "$P3"
fi

# ---------- Copilot：--additional-mcp-config（起動ごとのファイル）で渡す ----------
if want copilot && [ -n "$COPILOT" ]; then
  say "== GitHub Copilot CLI（--additional-mcp-config。設定には残さない） =="
  mcp_json "$OUT/mcp-copilot-ok.json" "poc-copilot" ', "tools": ["*"]'
  mcp_json "$OUT/mcp-copilot-ng.json" "invalid-copilot" ', "tools": ["*"]'
  CP=(--allow-all-tools --deny-tool 'shell(git push)' --disable-builtin-mcps -s)
  run copilot-T1 "$COPILOT" -p "$P1" --additional-mcp-config "@$OUT/mcp-copilot-ok.json" "${CP[@]}"
  run copilot-T2 "$COPILOT" -p "$P1" --additional-mcp-config "@$OUT/mcp-copilot-ng.json" "${CP[@]}"
  run copilot-T3 "$COPILOT" -p "$P3" --additional-mcp-config "@$OUT/mcp-copilot-ok.json" "${CP[@]}"
fi

# ---------- AGY：agy mcp add で登録し、終わったら取り外す ----------
if want agy && [ -n "$AGY" ]; then
  say "== Antigravity CLI（agy mcp add で登録し、最後に取り外す。起動ごとの渡し方があるかは別に試す） =="
  if "$AGY" mcp list 2>&1 | grep -qw hub; then
    say "AGY: 既に hub という名前のMCPサーバーが登録されている。上書きを避けるため AGY の検証を中止した。"
  else
    AG=(--dangerously-skip-permissions --output-format stream-json)
    # A: 起動ごとの設定（--settings）で渡せるかを先に試す（登録なしの状態で）
    run agy-T0-settings "$AGY" -p "$P1" --settings "{\"mcpServers\":{\"hub\":{\"type\":\"http\",\"url\":\"$URL\",\"headers\":{\"Authorization\":\"Bearer poc-agy-settings\"}}}}" "${AG[@]}"
    # B: 登録して試す
    "$AGY" mcp add --header "Authorization: Bearer poc-agy" hub "$URL" > "$OUT/agy-mcp-add.log" 2>&1
    say "AGY: agy mcp add の結果: $(tail -1 "$OUT/agy-mcp-add.log")"
    run agy-T1 "$AGY" -p "$P1" "${AG[@]}"
    run agy-T3 "$AGY" -p "$P3" "${AG[@]}"
    "$AGY" mcp add --header "Authorization: Bearer invalid-agy" hub "$URL" > "$OUT/agy-mcp-add-ng.log" 2>&1
    run agy-T2 "$AGY" -p "$P1" "${AG[@]}"
    "$AGY" mcp remove hub > "$OUT/agy-mcp-remove.log" 2>&1
    say "AGY: agy mcp remove の結果: $(tail -1 "$OUT/agy-mcp-remove.log")"
    say "AGY: 取外し後の一覧: $("$AGY" mcp list 2>&1 | tr '\n' ' ' | cut -c1-200)"
  fi
fi

say "全ログ: $OUT"
say "要約:   $SUMMARY"

# 置き場所に results/ があり書き込めるなら、結果を写す（監督のユーザーから読めるようにする）
if [ -d "$HERE/results" ] && [ -w "$HERE/results" ]; then
  DEST="$HERE/results/$(date '+%Y%m%d-%H%M%S')-$(whoami)"
  mkdir -p "$DEST" && cp "$OUT"/*.log "$SUMMARY" "$DEST"/ 2>/dev/null && chmod -R a+rX "$DEST"
  echo "結果の写し: $DEST"
fi
