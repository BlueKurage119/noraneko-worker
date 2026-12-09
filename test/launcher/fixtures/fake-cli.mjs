#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

// 標準入力が空であることを読む
const stdinBuf = readFileSync(0);

const info = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  stdinLength: stdinBuf.length,
  env: {
    NORANEKO_MCP_URL: process.env.NORANEKO_MCP_URL ?? null,
    NORANEKO_MCP_TOKEN: process.env.NORANEKO_MCP_TOKEN ?? null,
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? null,
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? null,
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? null,
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? null,
    LC_ALL: process.env.LC_ALL ?? null,
    TZ: process.env.TZ ?? null,
    TERM: process.env.TERM ?? null,
    LEAKED_TEST_VAR: process.env.LEAKED_TEST_VAR ?? null,
  },
};

process.stdout.write(`${JSON.stringify(info)}\n`);

const joined = process.argv.join(' ');
if (joined.includes('MODE:exit7')) {
  process.stderr.write('simulated error\n');
  process.exit(7);
}
if (joined.includes('MODE:spawn-child')) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  process.stdout.write(`CHILD_PID:${child.pid}\n`);
  // 親と子が kill-process-group で消されるのを待つ
  setInterval(() => {}, 1000);
}
