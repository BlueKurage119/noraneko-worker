#!/usr/bin/env node
// cli-status の試験用の実行ファイル。引数で動きを変える
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const mode = process.argv[2] ?? '--version';

if (mode === '--version') {
  process.stdout.write('fake-status 1.2.3\n');
  process.exit(0);
}

if (mode === 'env') {
  process.stdout.write(`${JSON.stringify(Object.keys(process.env).sort())}\n`);
  process.exit(0);
}

if (mode === 'argv') {
  process.stdout.write(`${JSON.stringify(process.argv.slice(2))}\n`);
  process.exit(0);
}

if (mode === 'big') {
  process.stdout.write('x'.repeat(20000));
  process.exit(0);
}

if (mode === 'fail') {
  process.stderr.write('failed\n');
  process.exit(7);
}

if (mode === 'leaderexit') {
  // リーダーだけ先に終わり、出力のパイプを持った孫がグループに残る（close が来ない）
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
  writeFileSync('pids.txt', `${process.pid} ${grandchild.pid}\n`);
  process.exit(0);
}

if (mode === 'sleep') {
  // 同じグループに孫を残して眠る（時間切れでグループごと止まることを確かめる）
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync('pids.txt', `${process.pid} ${grandchild.pid}\n`);
  setInterval(() => {}, 1000);
} else {
  process.exit(9);
}
