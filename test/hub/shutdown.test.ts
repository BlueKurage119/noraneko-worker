import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { confirmProcessEnded, createHub, hashToken, hasSlotEndUnconfirmed } from '../../src/hub/index.ts';
import {
  COMMIT_BUILD_1_DELIV,
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
} from './fakes.ts';

// 起票と編成まで行い、設計の起動を1件発生させる
async function setup(prefix: string, launcher: FakeLauncherPort, git: FakeHubGitPort) {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), prefix));
  const clock = new FakeClock();
  const orchToken = `orch-${prefix}`;
  const hub = createHub({
    dbPath: ':memory:',
    config: makeTestConfig(),
    orchestratorTokenHash: hashToken(orchToken),
    hubHomeDir: tmpDir,
    launcher,
    git,
    workerRuntime: createTestWorkerRuntime(tmpDir),
    now: clock.now,
  });
  const orchConn = await connectInMemoryMcp(hub, orchToken, orchToken);
  const post = await callMcpTool<{ work_no: string }>(orchConn.client, 'post_contract', {
    idempotency_key: `${prefix}post`,
    project: 'demo',
    requirement: '終了処理試験',
    acceptance: ['条件'],
  });
  if (post.outcome !== 'accepted') throw new Error('unexpected');
  await callMcpTool(orchConn.client, 'propose_roster', {
    idempotency_key: `${prefix}roster`,
    work_no: post.hub.work_no,
    slots: [
      { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
      { phase: 'build', cli: 'codex', model: 'gpt-5' },
      { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
    ],
  });
  await orchConn.close();
  return { hub, tmpDir, workNo: post.hub.work_no };
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('条件が満たされませんでした');
}

describe('終了処理と枠停止の解除', () => {
  it('起動通知待ちの起動も、通知の到着後に終了させてから shutdown が戻る', async () => {
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    let releaseStarted: () => void = () => undefined;
    launcher.startedGate = new Promise<void>((r) => {
      releaseStarted = r;
    });
    const { hub, tmpDir } = await setup('nrk-sd-start-', launcher, git);
    try {
      await waitFor(() => launcher.launched.length === 1);
      const row = hub.db.prepare('SELECT pgid FROM launches').get() as { pgid: number | null };
      assert.equal(row.pgid, null);

      const closing = hub.close();
      setTimeout(releaseStarted, 20);
      await closing;
      const rec = launcher.launched[0];
      assert.ok(rec !== undefined);
      assert.equal(rec.killed, true, '起動通知の後に終了要求が送られていない');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('実行中のマージ照合を待ってから台帳を閉じる', async () => {
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const { hub, tmpDir, workNo } = await setup('nrk-sd-merge-', launcher, git);
    try {
      await hub.jobs.drainJobs();
      // 照合対象にするため、台帳を直接 awaiting_merge にする（終了待ちの確認だけが目的）
      hub.db
        .prepare("UPDATE tickets SET state = 'awaiting_merge', accepted_commit = ? WHERE work_no = ?")
        .run(COMMIT_BUILD_1_DELIV, workNo);
      let releaseMerge: () => void = () => undefined;
      git.mergeEvidenceGate = new Promise<void>((r) => {
        releaseMerge = r;
      });
      const checking = hub.jobs.runMergeCheckOnce();
      await waitFor(() => git.calls.some((c) => c.op === 'mergeEvidence'));

      let closed = false;
      const closing = hub.close().then(() => {
        closed = true;
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(closed, false, '照合の完了前に close が戻った');
      releaseMerge();
      await assert.doesNotReject(checking);
      await closing;
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('終了確認に一度失敗した起動は未確認として残り、終了確認の記録で解消される', async () => {
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const { hub, tmpDir } = await setup('nrk-sd-block-', launcher, git);
    try {
      await hub.jobs.drainJobs();
      const launch = hub.db.prepare('SELECT id, slot_id FROM launches').get() as { id: number; slot_id: number };

      launcher.killFailCount = 1;
      await hub.jobs.killLaunch(launch.id, 'delivered');
      assert.equal(hasSlotEndUnconfirmed(hub.db, launch.slot_id), true);

      const res = confirmProcessEnded(hub.db, {
        target: { kind: 'launch', launchId: launch.id },
        confirmedByUid: 1000,
        now: hub.ctx.now(),
      });
      assert.equal(res.ok, true);
      assert.equal(hasSlotEndUnconfirmed(hub.db, launch.slot_id), false);
    } finally {
      for (const rec of launcher.launched) {
        rec.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
      }
      await hub.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
