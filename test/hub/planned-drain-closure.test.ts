import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { WorkNo } from '../../src/contracts/common.ts';
import { createHub, hashToken, openLedgerReadOnly } from '../../src/hub/index.ts';
import {
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
} from './fakes.ts';

// Issue 50 の検収指摘 A-P1-1・A-P1-2 と、待機入りした準備の持越し（2.5 の 2・6）の試験

const ORCH_TOK = 'issue50-closure-orch';

function makeTempHubDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  chmodSync(dir, 0o700);
  return dir;
}

async function waitUntil(cond: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('待機条件が時間内に満たされませんでした');
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// 契約の起票と編成の提案（設計の起動の予約ができる）
async function postAndPropose(hub: ReturnType<typeof createHub>, suffix: string): Promise<WorkNo> {
  const orch = await connectInMemoryMcp(hub, ORCH_TOK, ORCH_TOK);
  try {
    const post = await callMcpTool<{ work_no: WorkNo }>(orch.client, 'post_contract', {
      idempotency_key: `post_${suffix}`,
      project: 'demo',
      requirement: `要件 ${suffix}`,
      acceptance: ['条件'],
    });
    assert.equal(post.outcome, 'accepted', JSON.stringify(post));
    if (post.outcome !== 'accepted') throw new Error('post failed');
    const roster = await callMcpTool(orch.client, 'propose_roster', {
      idempotency_key: `roster_${suffix}`,
      work_no: post.hub.work_no,
      slots: [
        { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
        { phase: 'build', cli: 'codex', model: 'gpt-5' },
        { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
      ],
    });
    assert.equal(roster.outcome, 'accepted', JSON.stringify(roster));
    return post.hub.work_no;
  } finally {
    await orch.close();
  }
}

function makeHub(tmpDir: string, launcher: FakeLauncherPort, git: FakeHubGitPort) {
  return createHub({
    dbPath: path.join(tmpDir, 'ledger.db'),
    config: makeTestConfig({ wait_for_event_timeout_ms: 10000 }),
    orchestratorTokenHash: hashToken(ORCH_TOK),
    hubHomeDir: tmpDir,
    launcher,
    git,
    workerRuntime: createTestWorkerRuntime(tmpDir),
    now: new FakeClock('2026-12-12T01:00:00.000Z').now,
    startPeriodicMergeCheck: false,
  });
}

describe('Issue 50 A-P1-1・A-P1-2：計画停止の閉鎖と待ち', () => {
  it('A-P1-1: 終了未確認を記録した担当は、終了通知が来なくても待たずに clean_exit_at まで進み、遅い終了通知は閉じた台帳に触れない', async () => {
    const tmpDir = makeTempHubDir('nrk-a-p1-1-');
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const hub = makeHub(tmpDir, launcher, git);
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      await postAndPropose(hub, 'closure_a1');
      await waitUntil(() => launcher.launched.length === 1);
      const rec = launcher.launched[0];
      assert.ok(rec !== undefined);
      await waitUntil(
        () =>
          (hub.db.prepare('SELECT pgid FROM launches WHERE id = ?').get(rec.launchId) as { pgid: number | null })
            .pgid !== null,
      );

      hub.requestDrain();
      let closed = false;
      const closing = hub.closeForDrain().then(() => {
        closed = true;
      });
      await sleep(80);
      assert.equal(closed, false, '稼働中の担当を待つ');

      // 明示停止が残存を記録する。起動係の launchCli は戻らない（終了通知が来ない）
      launcher.killRemaining = 2;
      await hub.jobs.killLaunch(rec.launchId, 'killed');
      await Promise.race([closing, sleep(3000)]);
      assert.equal(closed, true, '終了未確認を記録した担当は待機の対象から外れ、閉鎖に進む');

      const ro = openLedgerReadOnly(path.join(tmpDir, 'ledger.db'));
      try {
        const run = ro.prepare('SELECT clean_exit_at FROM hub_runs ORDER BY rowid DESC LIMIT 1').get() as {
          clean_exit_at: string | null;
        };
        assert.ok(run.clean_exit_at !== null, 'clean_exit_at を記録して閉じる');
        const unc = ro.prepare('SELECT reason FROM launch_end_unconfirmed WHERE launch_id = ?').get(rec.launchId) as
          | { reason: string }
          | undefined;
        assert.equal(unc?.reason, 'processes_remaining');
        const before = ro.prepare('SELECT end_reason, exit_code FROM launches WHERE id = ?').get(rec.launchId);

        // 閉鎖の後に遅い終了通知が届いても、閉じた台帳に触れず、記録は変わらない
        rec.resolveExit?.({ type: 'exit', code: 0, signal: null });
        await sleep(150);
        assert.deepEqual(
          ro.prepare('SELECT end_reason, exit_code FROM launches WHERE id = ?').get(rec.launchId),
          before,
        );
      } finally {
        ro.close();
      }
      assert.deepEqual(unhandled, [], '遅いコールバックが未処理の拒否を起こさない');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await hub.close().catch(() => undefined);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('A-P1-2: 5秒を超えて解放された準備は、結果を台帳に記録した後に閉じる（時間切れを完了扱いにしない）', async () => {
    const tmpDir = makeTempHubDir('nrk-a-p1-2-');
    const git = new FakeHubGitPort();
    const base = new FakeLauncherPort(git);
    let release: () => void = () => undefined;
    let entered = false;
    const launcher: FakeLauncherPort = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
      async createClone(req: Parameters<FakeLauncherPort['createClone']>[0]) {
        entered = true;
        await new Promise<void>((r) => {
          release = r;
        });
        return await base.createClone(req);
      },
    });
    const hub = makeHub(tmpDir, launcher, git);
    try {
      await postAndPropose(hub, 'closure_a2');
      await waitUntil(() => entered);
      hub.requestDrain();
      let closed = false;
      const closing = hub.closeForDrain().then(() => {
        closed = true;
      });
      // 5秒を超えても、準備が台帳を使い終わるまでは閉じない
      await sleep(5500);
      assert.equal(closed, false, '準備が終わるまで閉じない');
      const mid = openLedgerReadOnly(path.join(tmpDir, 'ledger.db'));
      try {
        const run = mid.prepare('SELECT clean_exit_at FROM hub_runs ORDER BY rowid DESC LIMIT 1').get() as {
          clean_exit_at: string | null;
        };
        assert.equal(run.clean_exit_at, null);
      } finally {
        mid.close();
      }

      release();
      await Promise.race([closing, sleep(3000)]);
      assert.equal(closed, true);
      const ro = openLedgerReadOnly(path.join(tmpDir, 'ledger.db'));
      try {
        // 準備の結果（作業クローンの登録）が台帳に残った後に clean_exit_at が入っている
        assert.equal((ro.prepare('SELECT COUNT(*) AS n FROM clones').get() as { n: number }).n, 1);
        const run = ro.prepare('SELECT clean_exit_at FROM hub_runs ORDER BY rowid DESC LIMIT 1').get() as {
          clean_exit_at: string | null;
        };
        assert.ok(run.clean_exit_at !== null);
        // 起動行は作らず、待ちの予約は次の運転へ残る
        assert.equal((ro.prepare('SELECT COUNT(*) AS n FROM launches').get() as { n: number }).n, 0);
        assert.equal(
          (ro.prepare("SELECT COUNT(*) AS n FROM launch_reservations WHERE status = 'waiting'").get() as { n: number })
            .n,
          1,
        );
      } finally {
        ro.close();
      }
    } finally {
      release();
      await hub.close().catch(() => undefined);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('持越し: 待機入りした後にクローン作成の失敗が戻っても、失敗の記録・一時停止・予約の取消しをせず、待ちを残して閉じる', async () => {
    const tmpDir = makeTempHubDir('nrk-carry-');
    const git = new FakeHubGitPort();
    const base = new FakeLauncherPort(git);
    let release: () => void = () => undefined;
    let entered = false;
    const launcher: FakeLauncherPort = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
      async createClone(_req: Parameters<FakeLauncherPort['createClone']>[0]) {
        entered = true;
        await new Promise<void>((r) => {
          release = r;
        });
        return { ok: false as const, error: { code: 'internal' as const, message: '試験用の失敗' } };
      },
    });
    const hub = makeHub(tmpDir, launcher, git);
    try {
      const workNo = await postAndPropose(hub, 'closure_carry');
      await waitUntil(() => entered);
      hub.requestDrain();
      const closing = hub.closeForDrain();
      await sleep(50);
      release();
      await Promise.race([closing, sleep(3000)]);
      const ro = openLedgerReadOnly(path.join(tmpDir, 'ledger.db'));
      try {
        const t = ro.prepare('SELECT state, paused_from_state FROM tickets WHERE work_no = ?').get(workNo) as {
          state: string;
          paused_from_state: string | null;
        };
        assert.notEqual(t.state, 'paused', '待機入り後の失敗では一時停止にしない');
        const res = ro.prepare('SELECT status, close_reason FROM launch_reservations').all() as Array<{
          status: string;
          close_reason: string | null;
        }>;
        assert.deepEqual(
          res.map((r) => r.status),
          ['waiting'],
          '予約は閉じずに残る',
        );
        assert.equal(
          (
            ro.prepare("SELECT COUNT(*) AS n FROM operation_log WHERE operation = 'create_clone'").get() as {
              n: number;
            }
          ).n,
          0,
          '失敗を記録しない',
        );
        const run = ro.prepare('SELECT clean_exit_at FROM hub_runs ORDER BY rowid DESC LIMIT 1').get() as {
          clean_exit_at: string | null;
        };
        assert.ok(run.clean_exit_at !== null);
      } finally {
        ro.close();
      }
    } finally {
      release();
      await hub.close().catch(() => undefined);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
