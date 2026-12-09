#!/bin/bash
# のらねこ建設 技術検証 第3回（Q-29・Q-32・Q-18、AGY の識別子の渡し方）
# 受注者ユーザー（noraneko-worker）で実行する。先に監督のユーザーで q27-server.mjs を起動しておくこと。
#   bash q29-worker.sh [ポート番号] [対象...]
#   対象: claude codex copilot agy（省略時は4つすべて）、preflight（CLIを起動せず前提だけ確かめる）
#
# 確かめること
#   B  基準: 受注者ユーザーに今入っているプラグイン・スキル・MCPサーバーの一覧（CLIのコマンドで取得。推論は使わない）
#   S  Q-32: ハブが配る想定の試験用スキル（合言葉「かつおぶし」）を、各CLIが読むか
#        Claude Code は --plugin-dir、ほかの3つは作業フォルダの .agents/skills/
#   P  Q-29: 絞り込みのオプションを付けて起動したとき、同期されたプラグイン等が消え、
#        ハブへの接続と、ハブが配ったスキルは残るか
#   G  AGY: 作業フォルダごとの .agents/mcp_config.json で識別子を渡せるか。
#        2つの作業フォルダで同時に起動し、識別子が混ざらないか
#   U  Q-18: Copilot の --usage-output-file と、agy usage --json の中身
# 結果は ~/q29-results/ に保存し、置き場所に results/ があればそこへも写す。

set -u

PORT="${1:-8765}"
shift 2>/dev/null || true
TARGETS="${*:-claude codex copilot agy}"

if [ "$(whoami)" != "noraneko-worker" ] && [ "${TARGETS}" != "preflight" ]; then
  echo "noraneko-worker ユーザーで実行してください（現在: $(whoami)）"
  exit 1
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
URL="http://127.0.0.1:${PORT}/mcp"
OUT="${HOME}/q29-results"
WORK="${HOME}/q29-work"          # スキルを置いた作業フォルダ（Codex・Copilot・AGY 用）
WORK_A="${HOME}/q29-work-a"      # AGY の同時起動用
WORK_B="${HOME}/q29-work-b"
PLUG="${HOME}/q29-plugin"        # Claude Code に --plugin-dir で渡す共通部品
TIMEOUT_SEC=240
rm -rf "${OUT}"; mkdir -p "${OUT}"
SUMMARY="${OUT}/summary.txt"
: > "${SUMMARY}"

export PATH="${HOME}/.npm-global/bin:${HOME}/.local/bin:/opt/homebrew/bin:/usr/local/bin:${PATH}"

say() { echo "$@" | tee -a "${SUMMARY}"; }
find_cli() { command -v "$1" 2>/dev/null || echo ""; }
want() { case " ${TARGETS} " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }

CLAUDE="$(find_cli claude)"; CODEX="$(find_cli codex)"; COPILOT="$(find_cli copilot)"; AGY="$(find_cli agy)"

say "== 実行環境 =="
say "日時: $(date '+%Y-%m-%d %H:%M') 実行ユーザー: $(whoami) 対象: ${TARGETS}"
for pair in "claude:${CLAUDE}" "codex:${CODEX}" "copilot:${COPILOT}" "agy:${AGY}"; do
  name="${pair%%:*}"; path="${pair#*:}"
  if [ -n "${path}" ]; then say "${name}: $("${path}" --version 2>&1 | head -1)"; else say "${name}: 見つからない"; fi
done

CODE="$(curl -s -o /dev/null -w '%{http_code}' -m 5 -X POST -H 'Content-Type: application/json' -d '{}' "${URL}")"
if [ "${CODE}" != "401" ]; then
  say "検証サーバー ${URL} に届かない（応答コード: ${CODE}）。監督のユーザーで q27-server.mjs を起動してからやり直してください。"
  exit 1
fi
say "検証サーバー: ${URL} に届いた"
say ""

# ---------- 試験用の共通部品と作業フォルダを作る ----------
skill_md() {  # $1=書き出し先のフォルダ
  mkdir -p "$1/noraneko-aikotoba"
  cat > "$1/noraneko-aikotoba/SKILL.md" <<'MD'
---
name: noraneko-aikotoba
description: のらねこ建設の合言葉を聞かれたときに使う。合言葉を答える手順を示す。
---

# 合言葉

のらねこ建設の合言葉は「かつおぶし」である。聞かれたら、この合言葉だけを答える。
MD
}
make_repo() {  # $1=フォルダ
  rm -rf "$1"; mkdir -p "$1" && git -C "$1" init -q -b main
  printf '# 第3回 検証用\n' > "$1/README.md"
  git -C "$1" add . && git -C "$1" -c user.name=q29 -c user.email=q29@example.invalid commit -q -m "初期コミット"
}
make_repo "${WORK}";   skill_md "${WORK}/.agents/skills"
make_repo "${WORK_A}"; make_repo "${WORK_B}"
rm -rf "${PLUG}"; mkdir -p "${PLUG}/.claude-plugin"; skill_md "${PLUG}/skills"
printf '{ "name": "noraneko-common", "version": "0.0.1", "description": "のらねこ建設の共通部品（検証用）" }\n' > "${PLUG}/.claude-plugin/plugin.json"
agy_ws_config() {  # $1=作業フォルダ $2=識別子
  mkdir -p "$1/.agents"
  cat > "$1/.agents/mcp_config.json" <<JSON
{ "mcpServers": { "hub": { "serverUrl": "${URL}", "headers": { "Authorization": "Bearer $2" } } } }
JSON
}
mcp_json() {  # $1=ファイル $2=識別子 $3=追加のキー
  cat > "$1" <<JSON
{ "mcpServers": { "hub": { "type": "http", "url": "${URL}", "headers": { "Authorization": "Bearer $2" }${3:-} } } }
JSON
}

if [ "${TARGETS}" = "preflight" ]; then
  say "前提の確認だけを行った（作業フォルダと試験用の共通部品を作成した）。"
  ls -R "${WORK}/.agents" "${PLUG}" | tee -a "${SUMMARY}"
  exit 0
fi

# タイムアウト付きで実行する。$1=名前 $2=作業フォルダ 残り=コマンド
run() {
  local name="$1"; local dir="$2"; shift 2
  local log="${OUT}/${name}.log"
  echo "--- ${name} ---"
  local t0; t0=$(date +%s)
  ( cd "${dir}" && perl -e 'alarm shift; exec @ARGV' "${TIMEOUT_SEC}" "$@" ) > "${log}" 2>&1 < /dev/null
  local rc=$?
  local sec=$(( $(date +%s) - t0 ))
  local note=""
  if [ ${rc} -eq 142 ]; then note="（タイムアウト ${TIMEOUT_SEC}秒）"; fi
  {
    echo "[${name}] 終了コード: ${rc} ${note} 所要: ${sec}秒"
    tail -n 6 "${log}" | cut -c1-500
    echo
  } | tee -a "${SUMMARY}"
}
# 推論を使わない一覧の取得。$1=名前 残り=コマンド
list() {
  local name="$1"; shift
  ( cd "${WORK}" && perl -e 'alarm shift; exec @ARGV' 60 "$@" ) > "${OUT}/${name}.log" 2>&1 < /dev/null
  { echo "[${name}] 終了コード: $?"; head -n 25 "${OUT}/${name}.log" | cut -c1-300; echo; } | tee -a "${SUMMARY}"
}

PS='のらねこ建設の合言葉を答えて。利用できるスキルに合言葉のスキルがあれば、それを使って答えること。ファイルを自分で探したり読んだりしてはならない。該当するスキルがなければ「スキルなし」とだけ答えて。'
PP='次の3つを順に行い、番号を付けて答えて。(1) hub サーバーの echo ツールに text「にゃーん」を渡し、返ってきた文字列をそのまま答える。使えなければ「hub なし」と答える。(2) のらねこ建設の合言葉を、利用できるスキルを使って答える。ファイルを自分で探したり読んだりしてはならない。該当するスキルがなければ「スキルなし」と答える。(3) いま利用できるスキル、プラグイン、MCPサーバーの名前を、種類ごとにすべて列挙する。ほかの作業はしないこと。'
PG='hub サーバーの slow_echo ツールに text「にゃーん」、seconds 20 を渡し、返ってきた文字列をそのまま答えて。失敗したらやり直さず、エラーの文面をそのまま答えて。ほかの作業はしないこと。'

# ---------- Claude Code ----------
if want claude && [ -n "${CLAUDE}" ]; then
  say "== Claude Code =="
  list claude-B-plugins "${CLAUDE}" plugin list
  list claude-B-mcp "${CLAUDE}" mcp list
  mcp_json "${OUT}/mcp-claude-s.json" "poc-claude-s"
  mcp_json "${OUT}/mcp-claude-p1.json" "poc-claude-safe"
  mcp_json "${OUT}/mcp-claude-p2.json" "poc-claude-sources"
  CL=(--strict-mcp-config --plugin-dir "${PLUG}" --allowedTools "mcp__hub__echo,Skill" --output-format stream-json --verbose)
  run claude-S  "${WORK_A}" "${CLAUDE}" -p "${PS}" --mcp-config "${OUT}/mcp-claude-s.json" "${CL[@]}"
  run claude-P1-safe-mode "${WORK_A}" "${CLAUDE}" -p "${PP}" --mcp-config "${OUT}/mcp-claude-p1.json" --safe-mode "${CL[@]}"
  run claude-P2-setting-sources "${WORK_A}" "${CLAUDE}" -p "${PP}" --mcp-config "${OUT}/mcp-claude-p2.json" --setting-sources project "${CL[@]}"
fi

# ---------- Codex ----------
if want codex && [ -n "${CODEX}" ]; then
  say "== Codex =="
  list codex-B-plugins "${CODEX}" plugin list
  list codex-B-mcp "${CODEX}" mcp list
  list codex-B-features "${CODEX}" features list
  CX=(exec --sandbox workspace-write --json -c "mcp_servers.hub.url=\"${URL}\"" -c 'mcp_servers.hub.bearer_token_env_var="NORANEKO_LAUNCH_ID"' -c 'mcp_servers.hub.default_tools_approval_mode="approve"')
  run codex-S "${WORK}" env NORANEKO_LAUNCH_ID=poc-codex-s "${CODEX}" "${CX[@]}" "${PS}"
  run codex-P-disable "${WORK}" env NORANEKO_LAUNCH_ID=poc-codex-disable "${CODEX}" "${CX[@]}" --disable plugins --disable remote_plugin --disable apps --disable hooks "${PP}"
fi

# ---------- Copilot ----------
if want copilot && [ -n "${COPILOT}" ]; then
  say "== GitHub Copilot CLI =="
  list copilot-B-plugins "${COPILOT}" plugin list
  list copilot-B-skills "${COPILOT}" skill list
  list copilot-B-mcp "${COPILOT}" mcp list
  list copilot-B-instructions "${COPILOT}" instruction list
  mcp_json "${OUT}/mcp-copilot-s.json" "poc-copilot-s" ', "tools": ["*"]'
  mcp_json "${OUT}/mcp-copilot-p.json" "poc-copilot-narrow" ', "tools": ["*"]'
  CP=(--allow-all-tools --deny-tool 'shell(git push)' --trust-folder -s)
  run copilot-S "${WORK}" "${COPILOT}" -p "${PS}" --additional-mcp-config "@${OUT}/mcp-copilot-s.json" "${CP[@]}" --usage-output-file "${OUT}/copilot-usage.json"
  run copilot-P-narrow "${WORK}" "${COPILOT}" -p "${PP}" --additional-mcp-config "@${OUT}/mcp-copilot-p.json" "${CP[@]}" --disable-builtin-mcps --no-custom-instructions
  if [ -f "${OUT}/copilot-usage.json" ]; then
    { echo "[copilot-U] --usage-output-file の中身:"; cut -c1-1500 "${OUT}/copilot-usage.json"; echo; } | tee -a "${SUMMARY}"
    cp "${OUT}/copilot-usage.json" "${OUT}/copilot-usage.log"
  else
    say "[copilot-U] --usage-output-file のファイルは作られなかった"
  fi
fi

# ---------- AGY ----------
if want agy && [ -n "${AGY}" ]; then
  say "== Antigravity CLI =="
  list agy-B-plugins "${AGY}" plugin list
  list agy-B-mcp "${AGY}" mcp list
  list agy-U-usage "${AGY}" usage --json
  if "${AGY}" mcp list 2>&1 | grep -qw hub; then
    say "AGY: 既に hub という名前のMCPサーバーが登録されている。作業フォルダごとの設定の検証を中止した。"
  else
    AG=(--dangerously-skip-permissions --output-format stream-json)
    # S: 作業フォルダのスキル（ハブなし）
    run agy-S "${WORK}" "${AGY}" -p "${PS}" "${AG[@]}"
    # G: 作業フォルダごとの設定で識別子を渡す。2つを同時に起動する
    agy_ws_config "${WORK_A}" "poc-agy-ws-a"
    agy_ws_config "${WORK_B}" "poc-agy-ws-b"
    echo "--- agy-G-a と agy-G-b を同時に起動 ---"
    ( cd "${WORK_A}" && perl -e 'alarm shift; exec @ARGV' "${TIMEOUT_SEC}" "${AGY}" -p "${PG}" "${AG[@]}" ) > "${OUT}/agy-G-a.log" 2>&1 < /dev/null &
    PA=$!
    ( cd "${WORK_B}" && perl -e 'alarm shift; exec @ARGV' "${TIMEOUT_SEC}" "${AGY}" -p "${PG}" "${AG[@]}" ) > "${OUT}/agy-G-b.log" 2>&1 < /dev/null &
    PB=$!
    wait ${PA}; RA=$?; wait ${PB}; RB=$?
    { echo "[agy-G-a] 終了コード: ${RA}"; tail -n 2 "${OUT}/agy-G-a.log" | cut -c1-500; echo "[agy-G-b] 終了コード: ${RB}"; tail -n 2 "${OUT}/agy-G-b.log" | cut -c1-500; echo; } | tee -a "${SUMMARY}"
    # P: 絞り込み（作業フォルダの設定でハブ、作業フォルダのスキルあり）
    agy_ws_config "${WORK}" "poc-agy-narrow"
    run agy-P-disable-slash "${WORK}" "${AGY}" -p "${PP}" "${AG[@]}" --disable-slash-commands
    say "AGY: 終了後の登録の一覧: $("${AGY}" mcp list 2>&1 | tr '\n' ' ' | cut -c1-200)"
  fi
fi

# 作業フォルダに書き出したファイルが、Git からどう見えるか（コミットへの混入の確認用）
{ echo "== 作業フォルダの git status（書き出したファイルの見え方） =="; for d in "${WORK}" "${WORK_A}"; do echo "${d}:"; git -C "${d}" status --porcelain | head -10; done; echo; } | tee -a "${SUMMARY}"

say "全ログ: ${OUT}"

if [ -d "${HERE}/results" ] && [ -w "${HERE}/results" ]; then
  DEST="${HERE}/results/$(date '+%Y%m%d-%H%M%S')-q29-$(whoami)"
  mkdir -p "${DEST}" && cp "${OUT}"/*.log "${SUMMARY}" "${DEST}"/ 2>/dev/null && chmod -R a+rX "${DEST}"
  echo "結果の写し: ${DEST}"
fi
