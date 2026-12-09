#!/bin/bash
set -e; cd "$(dirname "$0")"; git init -q -b main repo; cd repo
git config user.name Kantoku; git config user.email kantoku@example.invalid
echo a > a; git add a; git commit -qm base
mk(){ git checkout -q -b "$1" main; echo "$1" > "$1"; git add "$1"; GIT_AUTHOR_NAME=worker GIT_AUTHOR_EMAIL=w@example.invalid GIT_COMMITTER_NAME=worker GIT_COMMITTER_EMAIL=w@example.invalid git commit -qm "$1"; git checkout -q main; }
mk w1; git merge -q --no-edit w1                      # 監督: fast-forward
mk w2; echo b > b; git add b; git commit -qm other; git merge -q --no-edit w2   # 監督: マージコミット
mk w3; GIT_COMMITTER_NAME=worker GIT_COMMITTER_EMAIL=w@example.invalid git merge -q --no-edit w3  # 担当の名前でマージ
mk w4; git reset -q --hard w4                          # リセットで取込み
mk w5; git rebase -q main w5 >/dev/null; git checkout -q main; git merge -q --ff-only w5
echo '--- .git/logs/refs/heads/main'; cut -c83- .git/logs/refs/heads/main
