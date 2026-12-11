import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LaunchOutputWriter, REDACTED, redactText } from '../../src/hubgit/launch-output.ts';

// Issue 33 B：CLI の出力の保存（AC-B1〜AC-B4）。待受けを使わない

const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'noraneko-i33b-'));
  const dir = path.join(root, 'launch-output');
  const logs: string[] = [];
  return {
    root,
    dir,
    logs,
    log: (l: string) => logs.push(l),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe('Issue 33 B：出力の保存', () => {
  it('AC-B1：stdout と stderr を交互に流すと、印付きで届いた順に入る。フォルダー 0700、ファイル 0600', () => {
    const t = setup();
    try {
      const w = new LaunchOutputWriter({ dir: t.dir, launchId: 5, secrets: [], log: t.log });
      w.write('stdout', b64('one\n'));
      w.write('stderr', b64('two\n'));
      w.write('stdout', b64('three\n'));
      w.write('stderr', b64('four\n'));
      w.close();
      const file = path.join(t.dir, '5.log');
      assert.equal(readFileSync(file, 'utf8'), '[stdout] one\n[stderr] two\n[stdout] three\n[stderr] four\n');
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(statSync(t.dir).mode & 0o777, 0o700);
      assert.equal(t.logs.length, 1);
      assert.match(t.logs[0] ?? '', /^起動 5 の出力：launch-output\/5\.log、\d+ バイト、省略なし$/);
      assert.ok(!t.logs.join('').includes('one'), 'ログに中身を書かない');
    } finally {
      t.cleanup();
    }
  });

  it('AC-B2：1 MiB を流すと、先頭 64 KiB と末尾 192 KiB が元と一致し、間は省略の1行だけ', () => {
    const t = setup();
    try {
      const w = new LaunchOutputWriter({ dir: t.dir, launchId: 1, secrets: [], log: t.log });
      let original = '';
      const line = `${'x'.repeat(99)}\n`;
      for (let i = 0; i < 10486; i += 1) {
        const text = `${String(i).padStart(5, '0')}${line}`;
        original += `[stdout] ${text}`;
        w.write('stdout', b64(text));
      }
      w.close();
      const orig = Buffer.from(original);
      assert.ok(orig.length > 1024 * 1024);
      const got = readFileSync(path.join(t.dir, '1.log'));
      const head = orig.subarray(0, 64 * 1024);
      const tail = orig.subarray(orig.length - 192 * 1024);
      const middleStart = head.length;
      const middleEnd = got.length - tail.length;
      assert.ok(got.subarray(0, head.length).equals(head), '先頭 64 KiB が一致');
      assert.ok(got.subarray(middleEnd).equals(tail), '末尾 192 KiB が一致');
      const omitted = orig.length - head.length - tail.length;
      const middle = got.subarray(middleStart, middleEnd).toString('utf8');
      const nl = head.at(-1) === 0x0a ? '' : '\n';
      assert.equal(middle, `${nl}… ${omitted} バイト省略 …\n`);
      assert.match(t.logs[0] ?? '', /省略あり$/);
    } finally {
      t.cleanup();
    }
  });

  it('AC-B3：トークン・合言葉は、チャンクの境目をまたいでも現れない。Bearer と既知の接頭辞の語は伏せられる', () => {
    const t = setup();
    try {
      const secrets = ['launch-token-ABCDEFGH', 'orch-token-12345678', 'pass-phrase-xyz'];
      const w = new LaunchOutputWriter({ dir: t.dir, launchId: 2, secrets, log: t.log });
      const stream = `a ${secrets[0]} b ${secrets[1]} c ${secrets[2]} d\nAuthorization: Bearer x\nghp_abcdef123 sk-test-1 github_pat_zzz gho_q\nend\n`;
      // 1 バイトずつ（境目がすべての位置に来る）
      for (const ch of stream) w.write('stdout', b64(ch));
      // 別のストリームでも、途中で切って流す
      const s2 = `err ${secrets[0]}\n`;
      w.write('stderr', b64(s2.slice(0, 9)));
      w.write('stderr', b64(s2.slice(9)));
      w.close();
      const text = readFileSync(path.join(t.dir, '2.log'), 'utf8');
      for (const s of secrets) assert.ok(!text.includes(s), `${s} が現れない`);
      for (const bad of ['Bearer x', 'ghp_abcdef123', 'sk-test-1', 'github_pat_zzz', 'gho_q']) {
        assert.ok(!text.includes(bad), `${bad} が現れない`);
      }
      assert.ok(text.includes(REDACTED));
      assert.ok(text.includes('Bearer '));
      assert.ok(text.includes('end'));
    } finally {
      t.cleanup();
    }
  });

  it('redactText：型による伏せ字', () => {
    assert.equal(redactText('Bearer abc.def', []), `Bearer ${REDACTED}`);
    assert.equal(redactText('x ghp_1 y', []), `x ${REDACTED} y`);
    assert.equal(redactText('plain text', ['zz']), 'plain text');
  });

  it('マルチバイトの文字がチャンクの境目で切れても、壊れない', () => {
    const t = setup();
    try {
      const w = new LaunchOutputWriter({ dir: t.dir, launchId: 3, secrets: [], log: t.log });
      const buf = Buffer.from('日本語\n');
      w.write('stdout', b64(buf.subarray(0, 4)));
      w.write('stdout', b64(buf.subarray(4)));
      w.close();
      const text = readFileSync(path.join(t.dir, '3.log'), 'utf8');
      assert.ok(text.includes('日本語'));
      assert.ok(!text.includes('�'));
    } finally {
      t.cleanup();
    }
  });

  it('AC-B4：201 本目を閉じたとき、最も古い1本が消え、200 本になる', () => {
    const t = setup();
    try {
      mkdirSync(t.dir, { recursive: true, mode: 0o700 });
      for (let i = 1; i <= 200; i += 1) writeFileSync(path.join(t.dir, `${i}.log`), 'x', { mode: 0o600 });
      writeFileSync(path.join(t.dir, 'memo.txt'), 'keep');
      const w = new LaunchOutputWriter({ dir: t.dir, launchId: 201, secrets: [], log: t.log });
      w.write('stdout', b64('new\n'));
      w.close();
      const logs = readdirSync(t.dir).filter((n) => n.endsWith('.log'));
      assert.equal(logs.length, 200);
      assert.ok(!existsSync(path.join(t.dir, '1.log')));
      assert.ok(existsSync(path.join(t.dir, '2.log')));
      assert.ok(existsSync(path.join(t.dir, '201.log')));
      assert.ok(existsSync(path.join(t.dir, 'memo.txt')), '対象外の名前は消さない');
    } finally {
      t.cleanup();
    }
  });

  it('保存先に作れないとき、例外を投げず、ログに1行だけ書き、以後は何もしない', () => {
    const t = setup();
    try {
      mkdirSync(t.dir, { recursive: true, mode: 0o700 });
      chmodSync(t.dir, 0o500);
      const w = new LaunchOutputWriter({ dir: t.dir, launchId: 9, secrets: ['s3cret-value'], log: t.log });
      assert.doesNotThrow(() => w.write('stdout', b64('s3cret-value\n')));
      assert.doesNotThrow(() => w.close());
      assert.doesNotThrow(() => w.close());
      assert.equal(t.logs.length, 1);
      assert.match(t.logs[0] ?? '', /起動 9 の出力の保存に失敗しました/);
      assert.ok(!t.logs[0]?.includes('s3cret-value'));
      chmodSync(t.dir, 0o700);
      assert.equal(readdirSync(t.dir).length, 0);
    } finally {
      chmodSync(t.dir, 0o700);
      t.cleanup();
    }
  });

  it('同じ名前の古いファイルが残っていても（台帳を作り直して起動 id が戻った場合）、消して作り直し、古い中身を混ぜない', () => {
    const t = setup();
    try {
      mkdirSync(t.dir, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(t.dir, '7.log'), 'OLD-CONTENT\n', { mode: 0o644 });
      const w = new LaunchOutputWriter({ dir: t.dir, launchId: 7, secrets: [], log: t.log });
      w.write('stdout', b64('new\n'));
      w.close();
      const file = path.join(t.dir, '7.log');
      assert.equal(readFileSync(file, 'utf8'), '[stdout] new\n');
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.ok(t.logs.every((l) => !l.includes('失敗')));
    } finally {
      t.cleanup();
    }
  });

  it('持ち越しの前に、そろった秘密を先に伏せる：末尾が自身・別の秘密・型の接頭辞の先頭と重なる秘密でも、前半が出ない', () => {
    const cases: Array<{ secrets: string[]; frames: string[]; bad: string[] }> = [
      // 秘密の末尾 a が、その秘密の先頭 a と同じ
      { secrets: ['abca'], frames: ['abca', '\n'], bad: ['abca', 'abc'] },
      // 別の秘密の先頭と重なる
      { secrets: ['xxyy', 'yyzz'], frames: ['xxyy', '\n'], bad: ['xxyy', 'xx'] },
      // 型の接頭辞（sk-、ghp_、Bearer）の先頭と同じ字で終わる
      { secrets: ['tok-s'], frames: ['tok-s', '\n'], bad: ['tok-'] },
      { secrets: ['pwB'], frames: ['pwB', 'earer x\n'], bad: ['pwB', 'Bearer x'] },
      { secrets: ['secretg'], frames: ['secretg', 'hp_abc\n'], bad: ['secret', 'ghp_abc'] },
    ];
    for (const [i, c] of cases.entries()) {
      const t = setup();
      try {
        const w = new LaunchOutputWriter({ dir: t.dir, launchId: 100 + i, secrets: c.secrets, log: t.log });
        for (const f of c.frames) w.write('stdout', b64(f));
        w.close();
        const text = readFileSync(path.join(t.dir, `${100 + i}.log`), 'utf8');
        for (const bad of c.bad) assert.ok(!text.includes(bad), `ケース${i}：${bad} が現れる：${text}`);
        assert.ok(text.includes(REDACTED));
      } finally {
        t.cleanup();
      }
    }
  });
});
