#!/bin/bash
# のらねこ建設 実機確認：cli-commit-worker.sh を、監督のユーザーから sudo で受注者ユーザーとして実行する。
# 起動係と同じ呼び方（-i なし、環境を引き継がない）なので、「sudo 経由で4CLIの認証が通るか」（表D10-2）も同時に分かる。
# 認証で失敗するCLIがあれば、それ自体が結果である。その場合は、受注者ユーザーの画面で cli-commit-worker.sh を直接実行して比べる。
#   bash cli-commit-sudo.sh
set -u
W=noraneko-worker
D=/Users/Shared/noraneko-dq10-cli
HERE="$(cd "$(dirname "$0")" && pwd)"
[ "$(whoami)" = "$W" ] && { echo "監督のユーザーで実行してください"; exit 1; }
mkdir -p "$D" && cp "$HERE/cli-commit-worker.sh" "$D/" && chmod 755 "$D" "$D/cli-commit-worker.sh" || exit 1
sudo -v || exit 1
sudo rm -rf "$D/results"; sudo mkdir "$D/results" && sudo chown "$W" "$D/results"
cd /
sudo -u "$W" -H env -i HOME="/Users/$W" USER="$W" LOGNAME="$W" PATH=/usr/bin:/bin:/usr/sbin:/sbin TERM=dumb DQ10_OUT="$D/results" bash "$D/cli-commit-worker.sh"
echo "ログ: $D/results（監督のユーザーから読める）"
