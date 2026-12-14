import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { WorkNo } from '../../src/contracts/common.ts';
import { createHub, hashToken, openLedger, startMain, syncProjects, validateHubConfig } from '../../src/hub/index.ts';
import {
  COMMIT_BASE,
  COMMIT_MERGE_1,
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  makeTestConfig,
  type PortCallRecord,
  testUidDeps,
} from './fakes.ts';

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr === null || typeof addr === 'string') {
        srv.close(() => reject(new Error('空きポートの取得に失敗しました')));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function canConnectTcp(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => {
      resolve(false);
    });
  });
}

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('待機条件が時間内に満たされませんでした');
}

describe('M1-1 ハブの本線の写し受け入れテスト（自動09〜13）', () => {
  it('自動09: 起動時の照合で done・台帳外・形違い・他プロジェクトの参照を消し、自プロジェクトの進行中を残す', async () => {
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-auto09-hub-')));
    try {
      const hubHome = path.join(tmpRoot, 'hub');
      mkdirSync(hubHome, { mode: 0o700 });
      chmodSync(hubHome, 0o700);
      const mcpPort = await allocateFreePort();
      const uiPort = await allocateFreePort();
      const cfg = makeTestConfig({
        mcp_port: mcpPort,
        ui_port: uiPort,
        projects: [
          {
            name: 'demo',
            repo_path: '/tmp/noraneko-demo-repo',
            mirror_path: '/tmp/noraneko-work/mirrors/demo.git',
            default_base_branch: 'main',
            supervisor_git: { name: 'Supervisor', email: 'sup@example.invalid' },
            checks: [],
          },
        ],
      });
      const configPath = path.join(hubHome, 'hub-config.json');
      writeFileSync(configPath, JSON.stringify(cfg), { mode: 0o600 });
      chmodSync(configPath, 0o600);

      // 事前に台帳へプロジェクト2件と各状態のチケットを作る
      const dbPath = path.join(hubHome, 'ledger.db');
      const db = openLedger(dbPath);
      try {
        const now = '2026-12-10T00:00:00.000Z';
        syncProjects(db, cfg.projects, now);
        syncProjects(
          db,
          [
            ...cfg.projects,
            {
              name: 'other-proj',
              repo_path: '/tmp/noraneko-other-repo',
              mirror_path: '/tmp/noraneko-work/mirrors/other.git',
              default_base_branch: 'main',
              supervisor_git: { name: 'Supervisor', email: 'sup@example.invalid' },
              checks: [],
            },
          ],
          now,
        );
        const demoId = (db.prepare('SELECT id FROM projects WHERE name = ?').get('demo') as { id: number }).id;
        const otherId = (db.prepare('SELECT id FROM projects WHERE name = ?').get('other-proj') as { id: number }).id;
        const insertTicket = db.prepare(
          `INSERT INTO tickets (project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by, state, route, return_count, last_transition_seq, created_at, updated_at)
           VALUES (?, ?, ?, 'req', '["ok"]', 'main', ?, 'supervisor', ?, 'normal', 0, 1, ?, ?)`,
        );
        insertTicket.run(demoId, 1, 'NRK-0000014', 'noraneko/NRK-0000014', 'building', now, now);
        insertTicket.run(demoId, 2, 'NRK-0000021', 'noraneko/NRK-0000021', 'done', now, now);
        insertTicket.run(otherId, 3, 'NRK-0000038', 'noraneko/NRK-0000038', 'building', now, now);
      } finally {
        db.close();
      }
      chmodSync(dbPath, 0o600);

      const git = new FakeHubGitPort();
      const launcher = new FakeLauncherPort(git);
      // 写しに 5種類の参照を仕込む
      git.mirrorRefs.set('refs/heads/noraneko/NRK-0000014', COMMIT_BASE); // demo 進行中 -> 残る
      git.mirrorRefs.set('refs/noraneko/checks/NRK-0000014', COMMIT_BASE); // demo 進行中 -> 残る
      git.mirrorRefs.set('refs/heads/noraneko/NRK-0000021', COMMIT_BASE); // demo done -> 消える
      git.mirrorRefs.set('refs/heads/noraneko/NRK-0000045', COMMIT_BASE); // 台帳にない -> 消える
      git.mirrorRefs.set('refs/heads/noraneko/NRK-0000038', COMMIT_BASE); // 他プロジェクト -> demo からは消える（ただし FakeHubGitPort は単一マップなので、呼び出し履歴で両方検証する）
      git.mirrorRefs.set('refs/heads/other', COMMIT_BASE); // 形違い -> deleteMirrorRef で消える

      const handle = await startMain({
        uidDeps: testUidDeps,
        env: { ...process.env, NORANEKO_HOME_DIR: hubHome },
        git,
        launcher,
        workerRuntime: createTestWorkerRuntime(tmpRoot),
        startUi: async () => async () => undefined,
        startPeriodicMergeCheck: false,
      });
      try {
        // demo の照合で 021・045・038 が deleteMirrorRefs、refs/heads/other が deleteMirrorRef で呼ばれ、014 は残る
        const delRefsCalls = git.calls.filter(
          (c) => c.port === 'git' && c.op === 'deleteMirrorRefs' && c.detail?.repo_path === '/tmp/noraneko-demo-repo',
        );
        const deletedWorkNos = new Set(delRefsCalls.map((c) => c.detail?.work_no));
        assert.equal(deletedWorkNos.has('NRK-0000021'), true);
        assert.equal(deletedWorkNos.has('NRK-0000045'), true);
        assert.equal(deletedWorkNos.has('NRK-0000038'), true);
        assert.equal(deletedWorkNos.has('NRK-0000014'), false);

        const delSingleCalls = git.calls.filter((c) => c.port === 'git' && c.op === 'deleteMirrorRef');
        assert.equal(
          delSingleCalls.some((c) => c.detail?.ref === 'refs/heads/other'),
          true,
        );

        assert.equal(git.mirrorRefs.has('refs/heads/noraneko/NRK-0000014'), true);
        assert.equal(git.mirrorRefs.has('refs/noraneko/checks/NRK-0000014'), true);
        assert.equal(git.mirrorRefs.has('refs/heads/other'), false);
      } finally {
        await handle.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動10: 担当の起動の順序（verifyAccess → sendToMirror → createClone）と不合格・送付失敗時の未起動・記録・通知', async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'nrk-auto10-hub-'));
    try {
      const clock = new FakeClock();
      const sharedCalls: PortCallRecord[] = [];
      const git = new FakeHubGitPort(sharedCalls);
      const launcher = new FakeLauncherPort(git, sharedCalls);
      const config = makeTestConfig();
      const orchToken = 'orch-secret-token-auto10';

      const hub = createHub({
        dbPath: path.join(tmpRoot, 'ledger.db'),
        config,
        orchestratorTokenHash: hashToken(orchToken),
        hubHomeDir: tmpRoot,
        launcher,
        git,
        workerRuntime: createTestWorkerRuntime(tmpRoot),
        now: clock.now,
        startPeriodicMergeCheck: false,
      });

      const { client, close } = await connectInMemoryMcp(hub, orchToken, orchToken);
      try {
        // 1. 正常系：verifyAccess → sendToMirror → createClone の順に1回ずつ呼ばれる
        const postRes = await callMcpTool<{ work_no: WorkNo }>(client, 'post_contract', {
          idempotency_key: 'auto10-post-1',
          project: 'demo',
          requirement: '自動10テスト',
          acceptance: ['a'],
        });
        assert.equal(postRes.outcome, 'accepted');
        const workNo = postRes.hub.work_no;

        const rosterRes = await callMcpTool<{ roster_version: number }>(client, 'propose_roster', {
          idempotency_key: 'auto10-roster-1',
          work_no: workNo,
          slots: [
            { phase: 'design', cli: 'codex', model: 'gpt-5' },
            { phase: 'build', cli: 'agy', model: 'gemini-pro' },
            { phase: 'accept', cli: 'copilot', model: 'claude-opus' },
          ],
        });
        assert.equal(rosterRes.outcome, 'accepted');

        await waitFor(() => launcher.launched.length === 1);

        const vaIdx = sharedCalls.findIndex((c) => c.op === 'verifyAccess');
        const sendIdx = sharedCalls.findIndex((c) => c.op === 'sendToMirror');
        const cloneIdx = sharedCalls.findIndex((c) => c.op === 'createClone');
        assert.ok(
          vaIdx >= 0 && sendIdx > vaIdx && cloneIdx > sendIdx,
          '呼び出し順序が verifyAccess → sendToMirror → createClone であること',
        );
        // 3操作はちょうど1回ずつ（少し待っても増えない）
        await new Promise((r) => setTimeout(r, 150));
        for (const op of ['verifyAccess', 'sendToMirror', 'createClone']) {
          assert.equal(sharedCalls.filter((c) => c.op === op).length, 1, `${op} がちょうど1回であること`);
        }
        assert.equal(sharedCalls[sendIdx]?.detail?.ref, `refs/heads/noraneko/${workNo}`);
        assert.equal(sharedCalls[vaIdx]?.detail?.source_repo_path, '/tmp/noraneko-demo-repo');
        assert.equal(sharedCalls[cloneIdx]?.detail?.mirror_path, '/tmp/noraneko-work/mirrors/demo.git');

        const acceptedLogs = hub.db
          .prepare("SELECT operation, result, target FROM operation_log WHERE operation = 'verify_access'")
          .all() as { operation: string; result: string; target: string }[];
        assert.equal(acceptedLogs.length, 1);
        assert.equal(acceptedLogs[0]?.result, 'accepted');
        assert.match(acceptedLogs[0]?.target ?? '', /^slot:\d+$/);

        // 2. 不合格パターンごとの検証（新規チケットを起票・編成する前に設定して検証）
        const failureCases: {
          name: string;
          setup: () => void;
          expectedOp: string;
          expectedCondition: string;
          expectedState?: string;
          checkDetail?: (d: Record<string, unknown>) => void;
        }[] = [
          {
            name: 'source_readable=true',
            setup: () => {
              launcher.overrideVerifyAccess = () => ({
                ok: true,
                result: { mirror_readable: true, mirror_writable: false, source_readable: true, probes: [] },
              });
            },
            expectedOp: 'verify_access',
            expectedCondition: 'verify_access_source_readable',
          },
          {
            name: 'mirror_writable=true',
            setup: () => {
              launcher.overrideVerifyAccess = () => ({
                ok: true,
                result: { mirror_readable: true, mirror_writable: true, source_readable: false, probes: [] },
              });
            },
            expectedOp: 'verify_access',
            expectedCondition: 'verify_access_mirror_writable',
          },
          {
            name: 'mirror_readable=false',
            setup: () => {
              launcher.overrideVerifyAccess = () => ({
                ok: true,
                result: { mirror_readable: false, mirror_writable: false, source_readable: false, probes: [] },
              });
            },
            expectedOp: 'verify_access',
            expectedCondition: 'verify_access_mirror_unreadable',
          },
          {
            name: 'multiple_failures_priority',
            setup: () => {
              launcher.overrideVerifyAccess = () => ({
                ok: true,
                result: { mirror_readable: false, mirror_writable: true, source_readable: true, probes: [] },
              });
            },
            expectedOp: 'verify_access',
            expectedCondition: 'verify_access_source_readable',
            checkDetail: (d) => {
              assert.equal(d.mirror_readable, false);
              assert.equal(d.mirror_writable, true);
              assert.equal(d.source_readable, true);
            },
          },
          {
            name: 'launcher_error',
            setup: () => {
              launcher.overrideVerifyAccess = () => ({
                ok: false,
                error: { code: 'not_found', message: 'not found' },
              });
            },
            expectedOp: 'verify_access',
            expectedCondition: 'verify_access_launcher_not_found',
          },
          {
            name: 'launcher_throws',
            setup: () => {
              launcher.overrideVerifyAccess = () => {
                throw new Error('verifyAccess 例外');
              };
            },
            expectedOp: 'verify_access',
            expectedCondition: 'verify_access_launcher_internal',
          },
          {
            name: 'sendToMirror_failed',
            setup: () => {
              launcher.overrideVerifyAccess = null;
              git.failNextSendToMirror = true;
            },
            expectedOp: 'send_to_mirror',
            expectedCondition: 'mirror_send_failed',
            // Issue 51 の 2.9：状態遷移による予約の、写しへの送付の失敗は一時停止にする
            expectedState: 'paused',
          },
        ];

        for (let i = 0; i < failureCases.length; i += 1) {
          const fc = failureCases[i];
          assert.ok(fc !== undefined);
          const clonesBefore = launcher.calls.filter((c) => c.op === 'createClone').length;
          const launchesBefore = launcher.launched.length;

          const p = await callMcpTool<{ work_no: WorkNo }>(client, 'post_contract', {
            idempotency_key: `auto10-fail-post-${i}`,
            project: 'demo',
            requirement: `自動10失敗-${fc.name}`,
            acceptance: ['a'],
          });
          assert.equal(p.outcome, 'accepted');
          const fWorkNo = p.hub.work_no;
          fc.setup();
          const failTicketId = (
            hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(fWorkNo) as { id: number }
          ).id;
          const countRejectedLogs = (): number =>
            (
              hub.db
                .prepare("SELECT COUNT(*) AS cnt FROM operation_log WHERE operation = ? AND result = 'rejected'")
                .get(fc.expectedOp) as { cnt: number }
            ).cnt;
          const countConditionNotices = (): number =>
            (
              hub.db
                .prepare("SELECT COUNT(*) AS cnt FROM posts WHERE ticket_id = ? AND kind = 'notice' AND summary LIKE ?")
                .get(failTicketId, `%${fc.expectedCondition}%`) as { cnt: number }
            ).cnt;
          const logsBefore = countRejectedLogs();
          const noticesBefore = countConditionNotices();

          await callMcpTool(client, 'propose_roster', {
            idempotency_key: `auto10-fail-roster-${i}`,
            work_no: fWorkNo,
            slots: [
              { phase: 'design', cli: 'codex', model: 'gpt-5' },
              { phase: 'build', cli: 'agy', model: 'gemini-pro' },
              { phase: 'accept', cli: 'copilot', model: 'claude-opus' },
            ],
          });

          const ticketRow = hub.db.prepare('SELECT id, state FROM tickets WHERE work_no = ?').get(fWorkNo) as {
            id: number;
            state: string;
          };
          await waitFor(() => countConditionNotices() > noticesBefore);
          await new Promise((r) => setTimeout(r, 150));
          // 今回の失敗で、記録と通知がちょうど1件ずつ増える
          assert.equal(countRejectedLogs() - logsBefore, 1, `${fc.name}: 記録がちょうど1件増えること`);
          assert.equal(countConditionNotices() - noticesBefore, 1, `${fc.name}: 通知がちょうど1件増えること`);

          assert.equal(launcher.calls.filter((c) => c.op === 'createClone').length, clonesBefore);
          assert.equal(launcher.launched.length, launchesBefore);

          const ticketAfter = hub.db.prepare('SELECT state FROM tickets WHERE id = ?').get(ticketRow.id) as {
            state: string;
          };
          assert.equal(ticketAfter.state, fc.expectedState ?? 'opened');

          const rejLog = hub.db
            .prepare(
              "SELECT detail FROM operation_log WHERE operation = ? AND result = 'rejected' ORDER BY id DESC LIMIT 1",
            )
            .get(fc.expectedOp) as { detail: string } | undefined;
          assert.ok(rejLog !== undefined, `${fc.name}: operation_log に rejected があること`);
          const detail = JSON.parse(rejLog.detail) as Record<string, unknown>;
          assert.equal(detail.condition, fc.expectedCondition);
          fc.checkDetail?.(detail);
        }
      } finally {
        await close();
        await hub.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動11: 検査の前に checks 参照が写しへ送られ、runChecks に mirror_path が渡り、送付失敗時は runChecks が呼ばれない', async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'nrk-auto11-hub-'));
    try {
      const clock = new FakeClock();
      const sharedCalls: PortCallRecord[] = [];
      const git = new FakeHubGitPort(sharedCalls);
      const launcher = new FakeLauncherPort(git, sharedCalls);
      const config = makeTestConfig();
      const orchToken = 'orch-secret-token-auto11';

      const hub = createHub({
        dbPath: path.join(tmpRoot, 'ledger.db'),
        config,
        orchestratorTokenHash: hashToken(orchToken),
        hubHomeDir: tmpRoot,
        launcher,
        git,
        workerRuntime: createTestWorkerRuntime(tmpRoot),
        now: clock.now,
        startPeriodicMergeCheck: false,
      });

      const { client, close } = await connectInMemoryMcp(hub, orchToken, orchToken);
      try {
        const postRes = await callMcpTool<{ work_no: WorkNo }>(client, 'post_contract', {
          idempotency_key: 'auto11-post-1',
          project: 'demo',
          requirement: '自動11テスト',
          acceptance: ['a'],
        });
        assert.equal(postRes.outcome, 'accepted');
        const workNo = postRes.hub.work_no;
        const ticketId = (hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number }).id;
        const project = hub.config.projects[0];
        assert.ok(project !== undefined);

        // 1. 正常系：sendToMirror が refs/noraneko/checks/<workNo> で呼ばれ、runChecks に mirror_path が渡る
        await hub.jobs.runChecksForDelivery({
          ticketId,
          workNo,
          project,
          targetCommit: COMMIT_BASE,
        });
        const sendIdx = sharedCalls.findIndex(
          (c) => c.op === 'sendToMirror' && c.detail?.ref === `refs/noraneko/checks/${workNo}`,
        );
        const runChecksIdx = sharedCalls.findIndex((c) => c.op === 'runChecks');
        assert.ok(sendIdx >= 0 && runChecksIdx > sendIdx);
        // 送付したコミットが、検査の対象コミットと一致する
        assert.equal(sharedCalls[sendIdx]?.commit, COMMIT_BASE);
        assert.equal(sharedCalls[sendIdx]?.commit, sharedCalls[runChecksIdx]?.commit);
        assert.equal(sharedCalls.filter((c) => c.op === 'sendToMirror').length, 1);
        assert.equal(sharedCalls[runChecksIdx]?.detail?.mirror_path, project.mirror_path);

        // 2. 送付失敗時は検査の基盤失敗が記録され、runChecks が呼ばれない
        const runChecksBefore = launcher.calls.filter((c) => c.op === 'runChecks').length;
        git.failNextSendToMirror = true;
        await hub.jobs.runChecksForDelivery({
          ticketId,
          workNo,
          project,
          targetCommit: COMMIT_BASE,
        });
        assert.equal(launcher.calls.filter((c) => c.op === 'runChecks').length, runChecksBefore);
        const failLog = hub.db
          .prepare("SELECT detail FROM operation_log WHERE operation = 'run_checks' ORDER BY id DESC LIMIT 1")
          .get() as { detail: string } | undefined;
        assert.ok(failLog !== undefined);
        assert.equal(JSON.parse(failLog.detail).condition, 'mirror_send_failed');
      } finally {
        await close();
        await hub.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動12: 完了（遷移 No.14）後に deleteMirrorRefs が呼ばれ、消去失敗時も done のまま記録と通知が残る', async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'nrk-auto12-hub-'));
    try {
      const clock = new FakeClock();
      const sharedCalls: PortCallRecord[] = [];
      const git = new FakeHubGitPort(sharedCalls);
      const launcher = new FakeLauncherPort(git, sharedCalls);
      const config = makeTestConfig();
      const orchToken = 'orch-secret-token-auto12';

      const hub = createHub({
        dbPath: path.join(tmpRoot, 'ledger.db'),
        config,
        orchestratorTokenHash: hashToken(orchToken),
        hubHomeDir: tmpRoot,
        launcher,
        git,
        workerRuntime: createTestWorkerRuntime(tmpRoot),
        now: clock.now,
        startPeriodicMergeCheck: false,
      });

      try {
        const projId = (hub.db.prepare('SELECT id FROM projects WHERE name = ?').get('demo') as { id: number }).id;
        const now = clock.now();
        let workSeq = 100;
        const prepareAwaitingMerge = (workNo: WorkNo) => {
          workSeq += 1;
          const tRes = hub.db
            .prepare(
              `INSERT INTO tickets (project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by, state, route, return_count, last_transition_seq, accepted_commit, created_at, updated_at)
               VALUES (?, ?, ?, 'req', '["ok"]', 'main', ?, 'supervisor', 'awaiting_merge', 'normal', 0, 1, ?, ?, ?)`,
            )
            .run(projId, workSeq, workNo, `noraneko/${workNo}`, COMMIT_BASE, now, now);
          return Number(tRes.lastInsertRowid);
        };

        git.mergeEvidenceValue = {
          base_head: COMMIT_MERGE_1,
          merged: true,
          how: 'merge_commit',
          merge_commit: COMMIT_MERGE_1,
          work_side_head: COMMIT_BASE,
          committer: { name: 'Supervisor', email: 'supervisor@example.invalid' },
          by_supervisor: true,
          commits_after_accept: [],
        };

        // 1. 正常系
        const t1 = prepareAwaitingMerge('NRK-0000014');
        git.mirrorRefs.set('refs/heads/noraneko/NRK-0000014', COMMIT_BASE);
        await hub.jobs.runMergeCheckOnce();
        await waitFor(() => git.calls.some((c) => c.op === 'deleteMirrorRefs' && c.detail?.work_no === 'NRK-0000014'));
        assert.equal(
          (hub.db.prepare('SELECT state FROM tickets WHERE id = ?').get(t1) as { state: string }).state,
          'done',
        );
        assert.equal(git.mirrorRefs.has('refs/heads/noraneko/NRK-0000014'), false);
        await new Promise((r) => setTimeout(r, 150));
        assert.equal(
          git.calls.filter((c) => c.op === 'deleteMirrorRefs' && c.detail?.work_no === 'NRK-0000014').length,
          1,
          'deleteMirrorRefs がちょうど1回であること',
        );

        // 2. 消去失敗時もチケットが done のまま、operation_log と notice ができる
        const t2 = prepareAwaitingMerge('NRK-0000021');
        git.failDeleteMirrorRefs = true;
        await hub.jobs.runMergeCheckOnce();
        await waitFor(() =>
          Boolean(
            hub.db
              .prepare("SELECT 1 FROM operation_log WHERE operation = 'mirror_cleanup' AND target = 'NRK-0000021'")
              .get(),
          ),
        );
        assert.equal(
          (hub.db.prepare('SELECT state FROM tickets WHERE id = ?').get(t2) as { state: string }).state,
          'done',
        );
        const cleanupLog = hub.db
          .prepare("SELECT result FROM operation_log WHERE operation = 'mirror_cleanup' AND target = 'NRK-0000021'")
          .get() as { result: string };
        assert.equal(cleanupLog.result, 'rejected');
        // 完了通知とは別に、mirror_cleanup の失敗通知がちょうど1件（宛先は統括・監督）
        const cleanupNotices = hub.db
          .prepare("SELECT summary, to_json FROM posts WHERE ticket_id = ? AND kind = 'notice' AND summary LIKE ?")
          .all(t2, '%完了後の本線の写し参照の消去に失敗しました%') as { summary: string; to_json: string }[];
        assert.equal(cleanupNotices.length, 1);
        assert.match(cleanupNotices[0]?.summary ?? '', /NRK-0000021/);
        assert.deepEqual(JSON.parse(cleanupNotices[0]?.to_json ?? '[]'), ['orchestrator', 'supervisor']);
        const doneNotices = hub.db
          .prepare("SELECT COUNT(*) AS cnt FROM posts WHERE ticket_id = ? AND kind = 'notice' AND summary LIKE ?")
          .get(t2, '%完了しました（遷移 No.14）%') as { cnt: number };
        assert.equal(doneNotices.cnt, 1, '完了通知は失敗通知と別に1件あること');
        const cleanupLogCount = hub.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM operation_log WHERE operation = 'mirror_cleanup' AND target = 'NRK-0000021'",
          )
          .get() as { cnt: number };
        assert.equal(cleanupLogCount.cnt, 1);
      } finally {
        await hub.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動13: ハブの起動を止める（設定不正・worker_runtime 欠落・verifyAccess 不合格・prepareMirror 失敗・照合失敗）', async () => {
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-auto13-hub-')));
    try {
      // 1. validateHubConfig の mirror_path 検証
      const baseCfg = makeTestConfig();
      const proj0 = baseCfg.projects[0];
      assert.ok(proj0 !== undefined);

      // mirror_path 欠落
      const { mirror_path: _mp, ...projWithoutMirror } = proj0;
      assert.throws(() => validateHubConfig({ ...baseCfg, projects: [projWithoutMirror] }));

      // 形が違う
      for (const badMirror of ['relative/m.git', '/tmp/m.git/', '/tmp/x/../m.git', '/tmp/no-suffix', '/tmp/-bad.git']) {
        assert.throws(() =>
          validateHubConfig({
            ...baseCfg,
            projects: [{ ...proj0, mirror_path: badMirror }],
          }),
        );
      }

      // 2件で重複
      assert.throws(() =>
        validateHubConfig({
          ...baseCfg,
          projects: [proj0, { ...proj0, name: 'demo2', repo_path: '/tmp/noraneko-demo-repo-2' }],
        }),
      );

      // 2. worker_runtime 欠落で通常起動が失敗する
      const hubHome1 = path.join(tmpRoot, 'hub1');
      mkdirSync(hubHome1, { mode: 0o700 });
      chmodSync(hubHome1, 0o700);
      const mcpPort = await allocateFreePort();
      const uiPort = await allocateFreePort();
      const cfgNoWr = makeTestConfig({ mcp_port: mcpPort, ui_port: uiPort });
      writeFileSync(path.join(hubHome1, 'hub-config.json'), JSON.stringify(cfgNoWr), { mode: 0o600 });
      chmodSync(path.join(hubHome1, 'hub-config.json'), 0o600);
      await assert.rejects(() =>
        startMain({
          uidDeps: testUidDeps,
          env: { ...process.env, NORANEKO_HOME_DIR: hubHome1 },
          startPeriodicMergeCheck: false,
        }),
      );

      // 3. verifyAccess 不合格・prepareMirror 失敗・照合消去失敗で MCP 待受けを始めず台帳を閉じる
      const runFailBoot = async (setup: (git: FakeHubGitPort, launcher: FakeLauncherPort) => void) => {
        const home = path.join(tmpRoot, `hub-fail-${Math.random().toString(16).slice(2, 8)}`);
        mkdirSync(home, { mode: 0o700 });
        chmodSync(home, 0o700);
        const mPort = await allocateFreePort();
        const uPort = await allocateFreePort();
        writeFileSync(
          path.join(home, 'hub-config.json'),
          JSON.stringify(makeTestConfig({ mcp_port: mPort, ui_port: uPort })),
          {
            mode: 0o600,
          },
        );
        chmodSync(path.join(home, 'hub-config.json'), 0o600);

        const git = new FakeHubGitPort();
        const launcher = new FakeLauncherPort(git);
        setup(git, launcher);

        let closedCalled = false;
        await assert.rejects(() =>
          startMain({
            uidDeps: testUidDeps,
            env: { ...process.env, NORANEKO_HOME_DIR: home },
            git,
            launcher,
            workerRuntime: createTestWorkerRuntime(tmpRoot),
            startUi: async () => async () => undefined,
            startPeriodicMergeCheck: false,
            createHub: (opts) => {
              const h = createHub(opts);
              const origClose = h.close.bind(h);
              return {
                ...h,
                close: async () => {
                  closedCalled = true;
                  await origClose();
                },
              };
            },
          }),
        );
        assert.equal(closedCalled, true, '失敗時に台帳が閉じられること');
        assert.equal(await canConnectTcp(mPort), false, 'MCP の待受けが始まっていないこと');
        const dbCheck = new DatabaseSync(path.join(home, 'ledger.db'), { readOnly: true });
        dbCheck.close();
      };

      await runFailBoot((_g, l) => {
        l.overrideVerifyAccess = () => ({
          ok: true,
          result: { mirror_readable: true, mirror_writable: true, source_readable: false, probes: [] },
        });
      });
      await runFailBoot((g) => {
        g.failPrepareMirror = true;
      });
      await runFailBoot((g) => {
        g.mirrorRefs.set('refs/heads/unknown-ref', COMMIT_BASE);
        g.failDeleteMirrorRef = true;
      });
      // deleteMirrorRefs（作業番号の2参照の消去）の失敗でも起動しない
      await runFailBoot((g) => {
        g.mirrorRefs.set('refs/heads/noraneko/NRK-0000099', COMMIT_BASE);
        g.failDeleteMirrorRefs = true;
      });

      // 4. 不正な設定は、git を差し込む起動でも、待受けを始めずに起動を止める
      const runBadConfigBoot = async (mutate: (cfg: ReturnType<typeof makeTestConfig>) => unknown) => {
        const home = path.join(tmpRoot, `hub-bad-${Math.random().toString(16).slice(2, 8)}`);
        mkdirSync(home, { mode: 0o700 });
        chmodSync(home, 0o700);
        const mPort = await allocateFreePort();
        const uPort = await allocateFreePort();
        writeFileSync(
          path.join(home, 'hub-config.json'),
          JSON.stringify(mutate(makeTestConfig({ mcp_port: mPort, ui_port: uPort }))),
          { mode: 0o600 },
        );
        chmodSync(path.join(home, 'hub-config.json'), 0o600);
        const git = new FakeHubGitPort();
        await assert.rejects(() =>
          startMain({
            uidDeps: testUidDeps,
            env: { ...process.env, NORANEKO_HOME_DIR: home },
            git,
            launcher: new FakeLauncherPort(git),
            workerRuntime: createTestWorkerRuntime(tmpRoot),
            startUi: async () => async () => undefined,
            startPeriodicMergeCheck: false,
          }),
        );
        assert.equal(await canConnectTcp(mPort), false, 'MCP の待受けが始まっていないこと');
        assert.equal(
          git.calls.some((c) => c.op === 'prepareMirror'),
          false,
          '設定の検査が写しの用意より先であること',
        );
      };
      await runBadConfigBoot((cfg) => ({
        ...cfg,
        projects: cfg.projects.map((p) => ({ ...p, mirror_path: '/tmp/noraneko-work/mirrors/no-suffix' })),
      }));
      await runBadConfigBoot((cfg) => ({
        ...cfg,
        projects: cfg.projects.map(({ mirror_path: _m, ...rest }) => rest),
      }));
      await runBadConfigBoot((cfg) => {
        const p0 = cfg.projects[0];
        return { ...cfg, projects: [p0, { ...p0, name: 'demo2', repo_path: '/tmp/noraneko-demo-repo-2' }] };
      });

      // 5. 通常起動（git を差し込まない）で、mirrors/ の不在・リンク・親の不一致があると起動しない
      const git0 = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const runRealGitBoot = async (prepare: (work: string, repo: string) => string, reason: RegExp) => {
        const base = realpathSync(mkdtempSync(path.join(tmpRoot, 'real-')));
        const work = path.join(base, 'work');
        const repo = path.join(base, 'repo');
        mkdirSync(work, { mode: 0o755 });
        mkdirSync(repo, { mode: 0o755 });
        execFileSync(git0, ['init', '-b', 'main', repo]);
        const mirrorPath = prepare(work, repo);
        const home = path.join(base, 'hub');
        mkdirSync(home, { mode: 0o700 });
        chmodSync(home, 0o700);
        const mPort = await allocateFreePort();
        const uPort = await allocateFreePort();
        const baseCfg0 = makeTestConfig({ mcp_port: mPort, ui_port: uPort });
        const proj = baseCfg0.projects[0];
        assert.ok(proj !== undefined);
        const cfg = {
          ...baseCfg0,
          projects: [{ ...proj, repo_path: repo, mirror_path: mirrorPath }],
          worker_runtime: {
            work_root: work,
            git_path: git0,
            worker_home: path.join(base, 'worker-home'),
            path: ['/usr/bin', '/bin'],
            claude_allowed_tools: ['Read'],
            agy_skip_permissions: true,
          },
        };
        writeFileSync(path.join(home, 'hub-config.json'), JSON.stringify(cfg), { mode: 0o600 });
        chmodSync(path.join(home, 'hub-config.json'), 0o600);
        await assert.rejects(
          () =>
            startMain({
              uidDeps: testUidDeps,
              env: { ...process.env, NORANEKO_HOME_DIR: home },
              launcher: new FakeLauncherPort(new FakeHubGitPort()),
              workerRuntime: createTestWorkerRuntime(tmpRoot),
              startUi: async () => async () => undefined,
              startPeriodicMergeCheck: false,
            }),
          reason,
        );
        assert.equal(await canConnectTcp(mPort), false, 'MCP の待受けが始まっていないこと');
      };
      // mirrors/ がない
      await runRealGitBoot((work) => path.join(work, 'mirrors', 'demo.git'), /mirrors/);
      // mirrors/ がリンク
      await runRealGitBoot((work) => {
        const target = path.join(path.dirname(work), 'real-mirrors');
        mkdirSync(target, { mode: 0o755 });
        symlinkSync(target, path.join(work, 'mirrors'));
        return path.join(work, 'mirrors', 'demo.git');
      }, /mirrors/);
      // mirror_path の親が mirrors/ と一致しない
      await runRealGitBoot((work) => {
        mkdirSync(path.join(work, 'mirrors'), { mode: 0o755 });
        mkdirSync(path.join(work, 'elsewhere'), { mode: 0o755 });
        return path.join(work, 'elsewhere', 'demo.git');
      }, /mirror_path/);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動19: deleteMirrorRefs が呼ばれた時点で、チケットが done で遷移 No.14 が記録済みである（正常・消去失敗の両方）', async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'nrk-auto19-hub-'));
    try {
      const clock = new FakeClock();
      const sharedCalls: PortCallRecord[] = [];
      const git = new FakeHubGitPort(sharedCalls);
      const launcher = new FakeLauncherPort(git, sharedCalls);
      const dbPath = path.join(tmpRoot, 'ledger.db');
      const hub = createHub({
        dbPath,
        config: makeTestConfig(),
        orchestratorTokenHash: hashToken('orch-secret-token-auto19'),
        hubHomeDir: tmpRoot,
        launcher,
        git,
        workerRuntime: createTestWorkerRuntime(tmpRoot),
        now: clock.now,
        startPeriodicMergeCheck: false,
      });
      try {
        const projId = (hub.db.prepare('SELECT id FROM projects WHERE name = ?').get('demo') as { id: number }).id;
        const now = clock.now();
        let workSeq = 200;
        const prepareAwaitingMerge = (workNo: WorkNo) => {
          workSeq += 1;
          const tRes = hub.db
            .prepare(
              `INSERT INTO tickets (project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by, state, route, return_count, last_transition_seq, accepted_commit, created_at, updated_at)
               VALUES (?, ?, ?, 'req', '["ok"]', 'main', ?, 'supervisor', 'awaiting_merge', 'normal', 0, 1, ?, ?, ?)`,
            )
            .run(projId, workSeq, workNo, `noraneko/${workNo}`, COMMIT_BASE, now, now);
          return Number(tRes.lastInsertRowid);
        };
        git.mergeEvidenceValue = {
          base_head: COMMIT_MERGE_1,
          merged: true,
          how: 'merge_commit',
          merge_commit: COMMIT_MERGE_1,
          work_side_head: COMMIT_BASE,
          committer: { name: 'Supervisor', email: 'supervisor@example.invalid' },
          by_supervisor: true,
          commits_after_accept: [],
        };

        // 呼ばれた時点の台帳を、テストの変数に控える（本番のコードには口を足さない）
        const observed: { work_no: string; state: string | null; transitions: { transition_no: number }[] }[] = [];
        // ハブの書込みとは別の読取り専用の接続で読む（WAL なので、コミット済みの値だけが見える）
        git.onDeleteMirrorRefs = (req) => {
          const reader = new DatabaseSync(dbPath, { readOnly: true });
          try {
            const row = reader.prepare('SELECT id, state FROM tickets WHERE work_no = ?').get(req.work_no) as
              | { id: number; state: string }
              | undefined;
            const trs =
              row === undefined
                ? []
                : (reader
                    .prepare("SELECT transition_no FROM transitions WHERE ticket_id = ? AND to_state = 'done'")
                    .all(row.id) as { transition_no: number }[]);
            observed.push({ work_no: req.work_no, state: row?.state ?? null, transitions: trs });
          } finally {
            reader.close();
          }
        };

        // 1. 正常
        prepareAwaitingMerge('NRK-0000014');
        git.mirrorRefs.set('refs/heads/noraneko/NRK-0000014', COMMIT_BASE);
        await hub.jobs.runMergeCheckOnce();
        await waitFor(() => observed.some((o) => o.work_no === 'NRK-0000014'));

        // 2. 消去失敗
        prepareAwaitingMerge('NRK-0000021');
        git.failDeleteMirrorRefs = true;
        await hub.jobs.runMergeCheckOnce();
        await waitFor(() => observed.some((o) => o.work_no === 'NRK-0000021'));

        for (const workNo of ['NRK-0000014', 'NRK-0000021']) {
          const hits = observed.filter((o) => o.work_no === workNo);
          assert.equal(hits.length, 1, `${workNo}: 呼ばれた回数`);
          assert.equal(hits[0]?.state, 'done', `${workNo}: 呼ばれた時点で done`);
          assert.equal(hits[0]?.transitions.length, 1, `${workNo}: to_state = done の遷移が1件`);
          assert.equal(hits[0]?.transitions[0]?.transition_no, 14, `${workNo}: transition_no = 14`);
        }
      } finally {
        await hub.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動20: 起動を止める途中で startHttp・startUi が一度も呼ばれない（4つの場合）', async () => {
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-auto20-hub-')));
    try {
      const runFailBoot = async (
        setup: (git: FakeHubGitPort, launcher: FakeLauncherPort) => void,
        expected: RegExp,
      ) => {
        const home = path.join(tmpRoot, `hub-fail-${Math.random().toString(16).slice(2, 8)}`);
        mkdirSync(home, { mode: 0o700 });
        chmodSync(home, 0o700);
        const mPort = await allocateFreePort();
        const uPort = await allocateFreePort();
        writeFileSync(
          path.join(home, 'hub-config.json'),
          JSON.stringify(makeTestConfig({ mcp_port: mPort, ui_port: uPort })),
          { mode: 0o600 },
        );
        chmodSync(path.join(home, 'hub-config.json'), 0o600);

        const git = new FakeHubGitPort();
        const launcher = new FakeLauncherPort(git);
        setup(git, launcher);

        let closeDone = false;
        let hubRef: ReturnType<typeof createHub> | null = null;
        let startHttpCount = 0;
        let startUiCount = 0;
        await assert.rejects(
          () =>
            startMain({
              uidDeps: testUidDeps,
              env: { ...process.env, NORANEKO_HOME_DIR: home },
              git,
              launcher,
              workerRuntime: createTestWorkerRuntime(tmpRoot),
              startUi: async () => {
                startUiCount += 1;
                return async () => undefined;
              },
              startPeriodicMergeCheck: false,
              createHub: (opts) => {
                const h = createHub(opts);
                hubRef = h;
                const origClose = h.close.bind(h);
                const origStartHttp = h.startHttp.bind(h);
                return {
                  ...h,
                  startHttp: async (port?: number) => {
                    startHttpCount += 1;
                    return origStartHttp(port);
                  },
                  close: async () => {
                    await origClose();
                    closeDone = true;
                  },
                };
              },
            }),
          expected,
        );
        assert.equal(closeDone, true, '台帳の close() が正常に戻っていること');
        assert.ok(hubRef !== null);
        const closedHub: ReturnType<typeof createHub> = hubRef;
        assert.throws(() => closedHub.db.prepare('SELECT 1').get(), '閉じた後の台帳は使えないこと');
        assert.equal(startHttpCount, 0, 'startHttp が一度も呼ばれないこと');
        assert.equal(startUiCount, 0, 'startUi が一度も呼ばれないこと');
        assert.equal(await canConnectTcp(mPort), false, 'MCP の待受けが始まっていないこと');
      };

      await runFailBoot((_g, l) => {
        l.overrideVerifyAccess = () => ({
          ok: true,
          result: { mirror_readable: true, mirror_writable: true, source_readable: false, probes: [] },
        });
      }, /権限が要件を満たしません/);
      await runFailBoot((g) => {
        g.failPrepareMirror = true;
      }, /prepareMirror 強制失敗/);
      await runFailBoot((g) => {
        g.mirrorRefs.set('refs/heads/unknown-ref', COMMIT_BASE);
        g.failDeleteMirrorRef = true;
      }, /deleteMirrorRef 強制失敗/);
      await runFailBoot((g) => {
        g.mirrorRefs.set('refs/heads/noraneko/NRK-0000099', COMMIT_BASE);
        g.failDeleteMirrorRefs = true;
      }, /deleteMirrorRefs 強制失敗/);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('自動21: worker_runtime を省けるのは git と workerRuntime の両方を差し込む起動だけ', async () => {
    const tmpRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'nrk-auto21-hub-')));
    try {
      const prepareHome = async () => {
        const home = path.join(tmpRoot, `hub-${Math.random().toString(16).slice(2, 8)}`);
        mkdirSync(home, { mode: 0o700 });
        chmodSync(home, 0o700);
        const mPort = await allocateFreePort();
        const uPort = await allocateFreePort();
        // worker_runtime のない設定
        writeFileSync(
          path.join(home, 'hub-config.json'),
          JSON.stringify(makeTestConfig({ mcp_port: mPort, ui_port: uPort })),
          { mode: 0o600 },
        );
        chmodSync(path.join(home, 'hub-config.json'), 0o600);
        return { home, mPort };
      };

      const reason = /通常起動には hub-config\.json の worker_runtime が必須です/;
      const makeCounters = () => {
        const c = { startHttp: 0, startUi: 0 };
        return {
          c,
          startUi: async () => {
            c.startUi += 1;
            return async () => undefined;
          },
          createHub: ((opts: Parameters<typeof createHub>[0]) => {
            const h = createHub(opts);
            const orig = h.startHttp.bind(h);
            return {
              ...h,
              startHttp: async (port?: number) => {
                c.startHttp += 1;
                return orig(port);
              },
            };
          }) as typeof createHub,
        };
      };

      // ① git だけを差し込む
      {
        const { home, mPort } = await prepareHome();
        const git = new FakeHubGitPort();
        const k = makeCounters();
        await assert.rejects(
          () =>
            startMain({
              uidDeps: testUidDeps,
              env: { ...process.env, NORANEKO_HOME_DIR: home },
              git,
              launcher: new FakeLauncherPort(git),
              startUi: k.startUi,
              createHub: k.createHub,
              startPeriodicMergeCheck: false,
            }),
          reason,
        );
        assert.equal(k.c.startHttp, 0, '①: startHttp が呼ばれないこと');
        assert.equal(k.c.startUi, 0, '①: startUi が呼ばれないこと');
        assert.equal(await canConnectTcp(mPort), false, '①: MCP の待受けが始まっていないこと');
      }

      // ② workerRuntime だけを差し込む
      {
        const { home, mPort } = await prepareHome();
        const k = makeCounters();
        await assert.rejects(
          () =>
            startMain({
              uidDeps: testUidDeps,
              env: { ...process.env, NORANEKO_HOME_DIR: home },
              launcher: new FakeLauncherPort(new FakeHubGitPort()),
              workerRuntime: createTestWorkerRuntime(tmpRoot),
              startUi: k.startUi,
              createHub: k.createHub,
              startPeriodicMergeCheck: false,
            }),
          reason,
        );
        assert.equal(k.c.startHttp, 0, '②: startHttp が呼ばれないこと');
        assert.equal(k.c.startUi, 0, '②: startUi が呼ばれないこと');
        assert.equal(await canConnectTcp(mPort), false, '②: MCP の待受けが始まっていないこと');
      }

      // ③ 両方を差し込む
      {
        const { home } = await prepareHome();
        const git = new FakeHubGitPort();
        const handle = await startMain({
          uidDeps: testUidDeps,
          env: { ...process.env, NORANEKO_HOME_DIR: home },
          git,
          launcher: new FakeLauncherPort(git),
          workerRuntime: createTestWorkerRuntime(tmpRoot),
          startUi: async () => async () => undefined,
          startPeriodicMergeCheck: false,
        });
        try {
          assert.ok(handle.mcpPort > 0);
        } finally {
          await handle.close();
        }
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
