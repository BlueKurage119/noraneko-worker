import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { WorkNo } from '../../src/contracts/common.ts';
import { createHub, type HubInstance, hashToken, openLedgerReadOnly, serveUntilDrained } from '../../src/hub/index.ts';
import {
  COMMIT_DESIGN_1,
  COMMIT_DESIGN_1_DELIV,
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
  testUidDeps,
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
      assert.equal(launcher.releaseOutstandingCalls, 1, '閉鎖で、戻らない起動係の呼出しを切り離す');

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

async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = createNetServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr === null || typeof addr === 'string') {
        srv.close(() => reject(new Error('空きポートの取得に失敗しました')));
        return;
      }
      srv.close(() => resolve(addr.port));
    });
  });
}

describe('Issue 50 持越し：brief.json の書込みの失敗', () => {
  it('待機入りした後に brief.json の書込みの失敗が戻っても、起動の失敗を記録せず、予約を閉じず・一時停止にもしない', async () => {
    const tmpDir = makeTempHubDir('nrk-carry-write-');
    const git = new FakeHubGitPort();
    const base = new FakeLauncherPort(git);
    let release: () => void = () => undefined;
    let entered = false;
    const launcher: FakeLauncherPort = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
      async writeFile(_req: Parameters<FakeLauncherPort['writeFile']>[0]) {
        entered = true;
        await new Promise<void>((r) => {
          release = r;
        });
        return { ok: false as const, error: { code: 'internal' as const, message: '試験用の失敗' } };
      },
    });
    const hub = makeHub(tmpDir, launcher, git);
    try {
      const workNo = await postAndPropose(hub, 'closure_carry_write');
      await waitUntil(() => entered);
      hub.requestDrain();
      const closing = hub.closeForDrain();
      await sleep(50);
      release();
      await Promise.race([closing, sleep(3000)]);
      const ro = openLedgerReadOnly(path.join(tmpDir, 'ledger.db'));
      try {
        const t = ro.prepare('SELECT state FROM tickets WHERE work_no = ?').get(workNo) as { state: string };
        assert.notEqual(t.state, 'paused');
        const res = ro.prepare('SELECT status FROM launch_reservations').all() as Array<{ status: string }>;
        assert.deepEqual(
          res.map((r) => r.status),
          ['waiting'],
        );
        assert.equal((ro.prepare('SELECT COUNT(*) AS n FROM launches').get() as { n: number }).n, 0);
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

describe('Issue 50 C-07・C-08：稼働中の実シグナルと、期限後の判定', () => {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    it(`C-07: 稼働中の担当がいる運転に実際の ${signal} を送ると、担当の投稿と冪等の再送は通り、新規の起動は止まり、担当が終わると終了コード 0 で閉じる。期限後でも、受付時に有効だった担当は納品できる`, async () => {
      const tmpDir = makeTempHubDir('nrk-live-signal-');
      const mcpPort = await freePort();
      const uiPort = await freePort();
      writeFileSync(
        path.join(tmpDir, 'hub-config.json'),
        JSON.stringify(makeTestConfig({ mcp_port: mcpPort, ui_port: uiPort, wait_for_event_timeout_ms: 10000 })),
        { mode: 0o600 },
      );
      writeFileSync(path.join(tmpDir, 'orchestrator-token'), `${ORCH_TOK}\n`, { mode: 0o600 });
      writeFileSync(path.join(tmpDir, 'passphrase'), 'drainpass01\n', { mode: 0o600 });
      const clock = new FakeClock('2026-12-12T02:00:00.000Z');
      const git = new FakeHubGitPort();
      const launcher = new FakeLauncherPort(git);
      let hub: HubInstance | null = null;
      const origLog = console.log;
      const origErr = console.error;
      const printed: string[] = [];
      console.log = (m?: unknown) => {
        printed.push(String(m ?? ''));
      };
      console.error = () => undefined;
      const serving = serveUntilDrained({
        hubDir: tmpDir,
        startOptions: {
          uidDeps: testUidDeps,
          git,
          launcher,
          workerRuntime: createTestWorkerRuntime(tmpDir),
          startUi: async () => async () => undefined,
          startPeriodicMergeCheck: false,
          createHub: (opts) => {
            hub = createHub({ ...opts, now: clock.now });
            return hub;
          },
        },
      });
      let settled: number | null = null;
      void serving.then((c) => {
        settled = c;
      });
      try {
        await waitUntil(() => hub !== null && hub.runState() === 'running');
        const h = hub as unknown as HubInstance;
        await postAndPropose(h, `live_${signal.toLowerCase()}`);
        await waitUntil(() => launcher.launched.length === 1);
        const rec = launcher.launched[0];
        assert.ok(rec !== undefined);
        const worker = await connectInMemoryMcp(h, rec.token, ORCH_TOK);
        const claim = await callMcpTool(worker.client, 'claim_contract', { idempotency_key: 'live_claim_0001' });
        assert.equal(claim.outcome, 'accepted');
        const post1 = await callMcpTool(worker.client, 'post_message', {
          idempotency_key: 'live_post_0001',
          kind: 'question',
          to: ['orchestrator'],
          summary: '停止前の質問',
        });
        assert.equal(post1.outcome, 'accepted', JSON.stringify(post1));

        // 実際のシグナル（main.ts が登録した受け口に届く）
        assert.ok(process.listenerCount(signal) > 0);
        process.kill(process.pid, signal);
        await waitUntil(() => h.runState() === 'draining');
        await sleep(100);
        assert.equal(settled, null, '稼働中の担当を待つ');
        assert.ok(printed.join('\n').includes('待機中の担当（1件）'), printed.join('\n'));

        // 停止前に確定した変更は、冪等の再送で同じ応答が返る
        const replay = await callMcpTool(worker.client, 'post_message', {
          idempotency_key: 'live_post_0001',
          kind: 'question',
          to: ['orchestrator'],
          summary: '停止前の質問',
        });
        assert.equal(replay.outcome, 'accepted', JSON.stringify(replay));

        // 期限を過ぎても、受付時に有効だった担当の変更は受理される（期限だけを保留する）
        clock.advanceMs(120_000);
        const post2 = await callMcpTool(worker.client, 'post_message', {
          idempotency_key: 'live_post_0002',
          kind: 'question',
          to: ['orchestrator'],
          summary: '期限後の質問',
        });
        assert.equal(post2.outcome, 'accepted', JSON.stringify(post2));

        // 新規の起動は始まらない
        assert.equal(launcher.launched.length, 1);

        await worker.close();
        rec.resolveExit?.({ type: 'exit', code: 0, signal: null });
        await waitUntil(() => settled !== null, 10000);
        assert.equal(settled, 0);
        const ro = openLedgerReadOnly(path.join(tmpDir, 'ledger.db'));
        try {
          const run = ro
            .prepare('SELECT drain_requested_at, clean_exit_at FROM hub_runs ORDER BY rowid DESC LIMIT 1')
            .get() as {
            drain_requested_at: string | null;
            clean_exit_at: string | null;
          };
          assert.ok(run.drain_requested_at !== null && run.clean_exit_at !== null);
          assert.equal((ro.prepare('SELECT COUNT(*) AS n FROM launches').get() as { n: number }).n, 1);
        } finally {
          ro.close();
        }
      } finally {
        console.log = origLog;
        console.error = origErr;
        launcher.launched[0]?.resolveExit?.({ type: 'exit', code: 0, signal: null });
        if (settled === null) {
          process.kill(process.pid, signal);
          await Promise.race([serving, sleep(5000)]);
        }
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  }
});

describe('Issue 50 A-P1-2：MCP の常時接続と、切断後のツール処理', () => {
  it('常時の SSE 接続を残したままの計画停止でも、clean_exit_at まで進む', async () => {
    const tmpDir = makeTempHubDir('nrk-sse-');
    const git = new FakeHubGitPort();
    const launcher = new FakeLauncherPort(git);
    const hub = makeHub(tmpDir, launcher, git);
    const port = await freePort();
    await hub.startHttp(port);
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${ORCH_TOK}` } },
    });
    const client = new Client({ name: 'sse-test', version: '0.1.0' });
    try {
      await client.connect(transport);
      // 常時の GET が張られるのを待つ
      await sleep(300);
      hub.requestDrain();
      let closed = false;
      const closing = hub.closeForDrain().then(() => {
        closed = true;
      });
      await Promise.race([closing, sleep(5000)]);
      assert.equal(closed, true, '接続を残したままでも閉じる');
      const ro = openLedgerReadOnly(path.join(tmpDir, 'ledger.db'));
      try {
        const run = ro.prepare('SELECT clean_exit_at FROM hub_runs ORDER BY rowid DESC LIMIT 1').get() as {
          clean_exit_at: string | null;
        };
        assert.ok(run.clean_exit_at !== null);
      } finally {
        ro.close();
      }
    } finally {
      await client.close().catch(() => undefined);
      await hub.close().catch(() => undefined);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('クライアントが切断しても、進行中のツール処理（Git 待ちの read_deliverable）が終わるまで閉じず、終わった後に台帳へ記録される', async () => {
    const tmpDir = makeTempHubDir('nrk-tool-');
    let release: () => void = () => undefined;
    let entered = false;
    class GatedGit extends FakeHubGitPort {
      gate = false;
      override async readFileAt(req: { repo_path: string; commit: typeof COMMIT_DESIGN_1; path: string }) {
        if (this.gate) {
          entered = true;
          await new Promise<void>((r) => {
            release = r;
          });
        }
        return await super.readFileAt(req);
      }
    }
    const git = new GatedGit();
    const launcher = new FakeLauncherPort(git);
    const hub = makeHub(tmpDir, launcher, git);
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      await postAndPropose(hub, 'closure_tool');
      await waitUntil(() => launcher.launched.length === 1);
      const rec = launcher.launched[0];
      assert.ok(rec !== undefined);
      const worker = await connectInMemoryMcp(hub, rec.token, ORCH_TOK);
      await callMcpTool(worker.client, 'claim_contract', { idempotency_key: 'tool_claim_0001' });
      launcher.setCloneHead(rec.clonePath, COMMIT_DESIGN_1);
      launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# 設計書\n');
      const deliv = await callMcpTool(worker.client, 'submit_deliverable', {
        idempotency_key: 'tool_deliv_0001',
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'D', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      assert.equal(deliv.outcome, 'accepted', JSON.stringify(deliv));
      await worker.close();
      rec.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await hub.jobs.drainJobs();

      const orch = await connectInMemoryMcp(hub, ORCH_TOK, ORCH_TOK);
      const workNo = (hub.db.prepare('SELECT work_no FROM tickets').get() as { work_no: string }).work_no;
      git.gate = true;
      const pending = callMcpTool(orch.client, 'read_deliverable', {
        work_no: workNo,
        commit: COMMIT_DESIGN_1_DELIV,
        path: 'docs/design.md',
      }).catch(() => undefined);
      await waitUntil(() => entered);
      // クライアントが切断する。ツール処理は続いている
      await orch.close();
      hub.requestDrain();
      let closed = false;
      const closing = hub.closeForDrain().then(() => {
        closed = true;
      });
      await sleep(400);
      assert.equal(closed, false, '進行中のツール処理を待つ');

      release();
      await Promise.race([closing, sleep(5000)]);
      assert.equal(closed, true);
      await pending;
      const ro = openLedgerReadOnly(path.join(tmpDir, 'ledger.db'));
      try {
        const n = (
          ro.prepare("SELECT COUNT(*) AS n FROM operation_log WHERE operation = 'read_deliverable'").get() as {
            n: number;
          }
        ).n;
        assert.ok(n >= 1, 'ツール処理の記録が、閉じる前に台帳へ残る');
      } finally {
        ro.close();
      }
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      release();
      await hub.close().catch(() => undefined);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
