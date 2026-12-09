#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const mode = process.argv[2] ?? 'ok';

if (mode === 'ok') {
  process.stdout.write('check ok\n');
  process.exit(0);
}

if (mode === 'fail') {
  process.stderr.write('check failed\n');
  process.exit(2);
}

if (mode === 'sleep') {
  const ms = Number.parseInt(process.argv[3] ?? '5000', 10);
  setTimeout(() => {
    process.stdout.write('woke up\n');
    process.exit(0);
  }, ms);
}

if (mode === 'modify') {
  writeFileSync(path.join(process.cwd(), 'dirty-untracked.txt'), 'modified\n', 'utf8');
  process.stdout.write('modified tree\n');
  process.exit(0);
}

if (mode === 'large') {
  const size = Number.parseInt(process.argv[3] ?? '1100000', 10);
  process.stdout.write('A'.repeat(size), () => {
    process.exit(0);
  });
}

if (mode === 'check-env') {
  const hasSecret = process.env.NORANEKO_MCP_TOKEN !== undefined || process.env.SECRET_TEST_ENV !== undefined;
  process.stdout.write(hasSecret ? 'LEAKED' : 'CLEAN');
  process.exit(hasSecret ? 1 : 0);
}
