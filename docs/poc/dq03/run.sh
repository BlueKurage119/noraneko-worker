#!/bin/bash
cd "$(dirname "$0")"; rm -f t.db t.db-wal t.db-shm bk.db out.txt
for r in 1 2 3; do
  node writer.mjs t.db > out.txt 2>/dev/null & pid=$!
  sleep 1.5; kill -9 $pid; wait $pid 2>/dev/null
  echo "run $r 最後に確定を出力した組: $(grep -E '^[0-9]+$' out.txt | tail -n 1)"
  node check.mjs 2>&1 | grep -v -i 'experimental\|Use `node' ; rm -f bk.db
done
ls -la t.db*
