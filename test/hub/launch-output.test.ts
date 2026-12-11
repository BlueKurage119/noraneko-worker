import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { LaunchFrame } from '../../src/contracts/launcher.ts';
import { createHub, hashToken } from '../../src/hub/index.ts';
import {
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
} from './fakes.ts';

// Issue 33 B：起動から出力の保存までの連携（AC-B1 の連携、AC-B5）。待受けを使わない

const ORCH = 'orch-token-issue33b';
const PASS = 'passphrase-issue33b';
const b64 = (s: string) => Buffer.from(s).toString('base64');

async function run(opts: { readOnlyDir: boolean; mode?: 'frame' | 'return' }) {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-i33b-hub-'));
  const outDir = path.join(tmpDir, 'launch-output');
  if (opts.readOnlyDir) {
    mkdirSync(outDir, { mode: 0o700 });
    chmodSync(outDir, 0o500);
  }
  const git = new FakeHubGitPort();
  const launcher = new FakeLauncherPort(git);
  launcher.setAutoExit(true);
  const logs: string[] = [];
  // 起動のたびに、起動の識別子・統括のトークン・合言葉を含む出力のフレームを、started の直後に流す
  // mode=frame：exit フレームは通常どおり、launchCli の戻り値の終了コードだけを 9 に変える（exit_code が 0 なら、フレームの道で処理された）。
  // mode=return：exit フレームを落とす（exit_code が 9 なら、戻り値の道で処理された）
  const orig = launcher.launchCli.bind(launcher);
  launcher.launchCli = async (req, onFrame) => {
    const res = await orig(req, (f: LaunchFrame) => {
      if (f.type === 'exit' && opts.mode === 'return') return;
      onFrame(f);
      if (f.type === 'started') {
        onFrame({
          type: 'stdout',
          data_b64: b64(`token=${req.env.NORANEKO_MCP_TOKEN} orch=${ORCH} pass=${PASS}\nhello\n`),
        });
        onFrame({ type: 'stderr', data_b64: b64('warn: something\n') });
      }
    });
    if (opts.mode === undefined || !res.ok) return res;
    return { ok: true, result: { exit: { ...res.result.exit, code: 9 } } };
  };
  const hub = createHub({
    dbPath: ':memory:',
    config: makeTestConfig({ wait_for_event_timeout_ms: 300 }),
    orchestratorTokenHash: hashToken(ORCH),
    hubHomeDir: tmpDir,
    launcher,
    git,
    workerRuntime: createTestWorkerRuntime(tmpDir),
    now: new FakeClock().now,
    redactStrings: [ORCH, PASS],
    log: (l) => logs.push(l),
  });
  const orch = await connectInMemoryMcp(hub, ORCH, ORCH);
  try {
    const post = await callMcpTool<{ work_no: string }>(orch.client, 'post_contract', {
      idempotency_key: 'post_00001',
      project: 'demo',
      requirement: 'Issue 33 B の試験',
      acceptance: ['条件'],
    });
    assert.equal(post.outcome, 'accepted');
    if (post.outcome !== 'accepted') throw new Error('起票に失敗');
    await callMcpTool(orch.client, 'propose_roster', {
      idempotency_key: 'roster_00001',
      work_no: post.hub.work_no,
      slots: [
        { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
        { phase: 'build', cli: 'codex', model: 'gpt-5' },
        { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
      ],
    });
    await hub.jobs.drainJobs();
    const rec = launcher.launched[0];
    assert.ok(rec !== undefined);
    // 終了の処理（exit フレームの後の台帳の更新）が済むまで待つ
    for (let i = 0; i < 400; i += 1) {
      const r = hub.db.prepare('SELECT ended_at FROM launches WHERE id = ?').get(rec.launchId) as {
        ended_at: string | null;
      };
      if (r.ended_at !== null) break;
      await new Promise((res) => setTimeout(res, 5));
    }
    const launch = hub.db
      .prepare('SELECT end_reason, exit_code, ended_at FROM launches WHERE id = ?')
      .get(rec.launchId) as { end_reason: string | null; exit_code: number | null; ended_at: string | null };
    return { tmpDir, outDir, logs, rec, launch, hub, orch, launcher };
  } catch (e) {
    await orch.close();
    await hub.close();
    throw e;
  }
}

describe('Issue 33 B：起動から保存まで', () => {
  it('出力が launch-output/<id>.log に 0600 で残り、秘密は伏せられ、ログには中身が出ない', async () => {
    const r = await run({ readOnlyDir: false });
    try {
      const file = path.join(r.outDir, `${r.rec.launchId}.log`);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(statSync(r.outDir).mode & 0o777, 0o700);
      const text = readFileSync(file, 'utf8');
      assert.ok(text.includes('[stdout] token='));
      assert.ok(text.includes('[stderr] warn: something'));
      for (const s of [r.rec.token, ORCH, PASS]) assert.ok(!text.includes(s), '秘密が現れない');
      assert.equal(r.launch.end_reason, 'exited');
      assert.equal(r.launch.exit_code, 0);
      assert.ok(r.logs.some((l) => l.startsWith(`起動 ${r.rec.launchId} の出力：launch-output/${r.rec.launchId}.log`)));
      assert.ok(!r.logs.join('\n').includes('hello'));
    } finally {
      await r.orch.close();
      await r.hub.close();
      rmSync(r.tmpDir, { recursive: true, force: true });
    }
  });

  for (const mode of ['frame', 'return'] as const) {
    it(`AC-B5（${mode === 'frame' ? 'exit フレームの道' : 'launchCli の戻り値の道'}）：保存先に書けなくても、例外が出ず、end_reason・exit_code が書かれる。ログに失敗の1行、中身は出ない`, async () => {
      const r = await run({ readOnlyDir: true, mode });
      try {
        assert.equal(r.launch.end_reason, 'exited');
        assert.equal(r.launch.exit_code, mode === 'frame' ? 0 : 9);
        assert.notEqual(r.launch.ended_at, null);
        const failLines = r.logs.filter((l) => l.includes('の出力の保存に失敗しました'));
        assert.equal(failLines.length, 1);
        assert.ok(!r.logs.join('\n').includes('hello'));
        assert.ok(!r.logs.join('\n').includes(r.rec.token));
        assert.ok(!existsSync(path.join(r.outDir, `${r.rec.launchId}.log`)));
      } finally {
        chmodSync(r.outDir, 0o700);
        await r.orch.close();
        await r.hub.close();
        rmSync(r.tmpDir, { recursive: true, force: true });
      }
    });
  }
});
