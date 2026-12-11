import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { M12Io } from '../../src/hubgit/verify/m12-common.ts';
import {
  buildPreamble,
  judgeOutcome,
  type LiveCli,
  type LiveOutcome,
  outcomeLines,
  parseLiveArgs,
  plannedTmpDir,
  runLive,
} from '../../src/hubgit/verify/m33-answer-live.ts';

// Issue 33 の4.10：m33-answer-live の流す前の表示（AC-L1）。待受けを使わず、CLI も起こさない

function makeIo(onEnter: () => void): { io: M12Io; out: string[] } {
  const out: string[] = [];
  return {
    out,
    io: {
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      askEnter: async () => onEnter(),
      askYesNo: async () => false,
    },
  };
}

describe('Issue 33 AC-L1：m33-answer-live の流す前の表示', () => {
  it('既定は claude。使用量・一時フォルダー・残すものと消す1行・/opt に触れない旨が出る', () => {
    const tmp = path.join(os.tmpdir(), 'noraneko-m33-abcd1234');
    const text = buildPreamble({ cli: parseLiveArgs([]).cli, tmpDir: tmp }).join('\n');
    assert.ok(text.includes('claude'));
    assert.ok(text.includes('使用量'));
    assert.ok(text.includes(tmp));
    assert.ok(text.includes('残します'));
    assert.ok(text.includes(`rm -rf ${tmp}`));
    assert.ok(text.includes('/opt') && text.includes('触りません'));
    assert.ok(text.includes('受注者ユーザー'));
    assert.ok(text.includes('認証') && text.includes('読み出しません'));
  });

  it('選んだ CLI ごとに、外す権限の引数と「監督のユーザーで、確認なしに動く」旨が出る', () => {
    const tmp = path.join(os.tmpdir(), 'noraneko-m33-perm0001');
    const expectations: Array<[LiveCli, string[]]> = [
      ['claude', ['--allowedTools', 'Read', 'Edit', 'Write', 'Bash', 'mcp__hub__get_board', 'mcp__hub__post_message']],
      ['codex', ['danger-full-access']],
      ['copilot', ['--allow-all-tools']],
      ['agy', ['--dangerously-skip-permissions', '付けません']],
    ];
    for (const [cli, words] of expectations) {
      const text = buildPreamble({ cli, tmpDir: tmp }).join('\n');
      assert.ok(text.includes('監督のユーザーで、確認なしに動きます'), `${cli}：確認なしの旨`);
      for (const w of words) assert.ok(text.includes(w), `${cli}：${w}`);
    }
  });

  it('Enter の前に CLI を起こさず、一時フォルダーも作らない。Enter の後に初めて動く', async () => {
    const tmp = plannedTmpDir(os.tmpdir(), () => 'fixed0001');
    let executed = 0;
    let sawPreambleBeforeEnter = false;
    const fake = makeIo(() => {
      sawPreambleBeforeEnter = true;
      assert.equal(executed, 0);
      assert.ok(!existsSync(tmp));
    });
    const outcome: LiveOutcome = {
      answerPosts: 1,
      replyToQuestion: true,
      deliveries: 0,
      verdicts: 0,
      launchEndReason: 'exited',
      launchExitCode: 0,
    };
    const code = await runLive({
      argv: ['--cli', 'codex'],
      io: fake.io,
      tmpDir: tmp,
      execute: async ({ cli }) => {
        executed += 1;
        assert.equal(cli, 'codex');
        return outcome;
      },
    });
    assert.ok(sawPreambleBeforeEnter);
    assert.equal(executed, 1);
    assert.equal(code, 0);
    assert.ok(fake.out.join('\n').includes('codex'));
    assert.ok(fake.out.join('\n').includes(`rm -rf ${tmp}`));
  });

  it('Enter で止められたら（例外）、何も起こさない', async () => {
    let executed = 0;
    const fake = makeIo(() => {
      throw new Error('止めた');
    });
    await assert.rejects(
      runLive({
        argv: [],
        io: fake.io,
        tmpDir: plannedTmpDir(os.tmpdir(), () => 'fixed0002'),
        execute: async () => {
          executed += 1;
          throw new Error('起こしてはいけない');
        },
      }),
      /止めた/,
    );
    assert.equal(executed, 0);
  });

  it('引数：--cli は4つのどれかだけ。ほかは止まる', () => {
    assert.equal(parseLiveArgs(['--cli', 'agy']).cli, 'agy');
    assert.equal(parseLiveArgs(['--cli=copilot']).cli, 'copilot');
    assert.throws(() => parseLiveArgs(['--cli', 'nope']), /--cli は/);
    assert.throws(() => parseLiveArgs(['--cli']), /--cli は/);
    assert.throws(() => parseLiveArgs(['--other']), /引数は取りません/);
  });

  it('合否：answer 1件・reply が質問を指す・納品判定0件のときだけ合格。満たさなければ終了コード1', async () => {
    const ok: LiveOutcome = {
      answerPosts: 1,
      replyToQuestion: true,
      deliveries: 0,
      verdicts: 0,
      launchEndReason: 'exited',
      launchExitCode: 0,
    };
    assert.equal(judgeOutcome(ok), true);
    for (const bad of [
      { ...ok, answerPosts: 0 },
      { ...ok, answerPosts: 2 },
      { ...ok, replyToQuestion: false },
      { ...ok, deliveries: 1 },
      { ...ok, verdicts: 1 },
    ]) {
      assert.equal(judgeOutcome(bad), false);
    }
    assert.ok(outcomeLines(ok).some((l) => l.includes('合格')));
    const fake = makeIo(() => {});
    const code = await runLive({
      argv: [],
      io: fake.io,
      tmpDir: plannedTmpDir(os.tmpdir(), () => 'fixed0003'),
      execute: async () => ({ ...ok, answerPosts: 0 }),
    });
    assert.equal(code, 1);
  });
});
