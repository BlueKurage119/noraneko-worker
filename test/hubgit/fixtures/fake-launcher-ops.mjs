#!/usr/bin/env node
// 起動係の口の試験用の実行ファイル。最後の引数（操作名）で応答を変える
import { writeFileSync } from 'node:fs';

const op = process.argv[process.argv.length - 1];
process.stdin.setEncoding('utf8');
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  if (process.env.FAKE_LAUNCHER_PID_FILE) {
    writeFileSync(process.env.FAKE_LAUNCHER_PID_FILE, String(process.pid));
  }
  if (process.env.FAKE_LAUNCHER_HANG === '1') {
    // 応答しない（時間の上限の試験）
    setInterval(() => {}, 1000);
    return;
  }
  const results = {
    list: { kind: 'clones', entries: [{ name: 'a/b', kind: 'clone' }], truncated: false },
    'rebuild-clone': { head: 'a'.repeat(40), had_dirty_tracked: false, had_untracked: true, fetched: false },
    'destroy-clone': { outcome: 'removed', reason: null, dirty_tracked: false, untracked: false },
    'cli-status': { exit_code: 0, signal: null, timed_out: false, output_b64: '', output_truncated: false },
  };
  // 古い起動係の代役：clone-status の応答に untracked がなく、新しい操作名を知らない
  if (process.env.FAKE_LAUNCHER_OLD === '1') {
    if (op === 'clone-status') {
      process.stdout.write(
        `${JSON.stringify({ ok: true, result: { head: 'a'.repeat(40), branch: 'noraneko/NRK-0000014', dirty_tracked: false } })}\n`,
      );
      return;
    }
    process.stdout.write(
      `${JSON.stringify({ ok: false, error: { code: 'invalid_input', message: '未知の操作名' } })}\n`,
    );
    process.exit(2);
  }
  const result = results[op];
  if (result === undefined) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, error: { code: 'invalid_input', message: '未知の操作名' } })}\n`,
    );
    process.exit(2);
  }
  process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
});
