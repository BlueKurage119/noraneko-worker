import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { WorkNo } from '../../src/contracts/common.ts';
import type { Envelope } from '../../src/contracts/envelope.ts';
import { LEDGER_DDL } from '../../src/contracts/ledger-schema.ts';
import type {
  CancelStampInput,
  PauseStampInput,
  ResumeStampInput,
  TicketDetailOutput,
} from '../../src/contracts/ui-api.ts';
import { hasLegacyBranchUpdateFailure } from '../../src/hub/followups.ts';
import {
  confirmProcessEnded,
  createHub,
  getDeliveryFollowupState,
  type HubInstance,
  hashToken,
  hasValidCheckRunForDelivery,
  openLedger,
} from '../../src/hub/index.ts';
import {
  COMMIT_BUILD_1_DELIV,
  COMMIT_BUILD_2_DELIV,
  COMMIT_DESIGN_1,
  COMMIT_DESIGN_1_DELIV,
  COMMIT_MERGE_1,
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  type LaunchedWorkerRecord,
  makeTestConfig,
} from './fakes.ts';

// Issue 50 4.1：C-12〜C-16 の受け入れ試験

const ORCH_TOK = 'issue50-followup-orch-token';
const SESS = { session_ref: 'issue50-followup-ui-session' };

interface TestHubEnv {
  tmpDir: string;
  dbPath: string;
  clock: FakeClock;
  git: FakeHubGitPort;
  launcher: FakeLauncherPort;
  hub: HubInstance;
  orch: Awaited<ReturnType<typeof connectInMemoryMcp>>;
  seq: number;
}

function nextKey(env: TestHubEnv, prefix: string): string {
  env.seq += 1;
  return `${prefix}_${String(env.seq).padStart(5, '0')}`;
}

async function createRestartableEnv(
  opts: { tmpDir?: string; clockStart?: string; git?: FakeHubGitPort; launcher?: FakeLauncherPort } = {},
): Promise<TestHubEnv> {
  const tmpDir = opts.tmpDir ?? mkdtempSync(path.join(os.tmpdir(), 'noraneko-f50-'));
  const dbPath = path.join(tmpDir, 'ledger.db');
  const clock = new FakeClock(opts.clockStart ?? '2026-12-12T00:00:00.000Z');
  const git = opts.git ?? new FakeHubGitPort();
  const launcher = opts.launcher ?? new FakeLauncherPort(git);
  const hub = createHub({
    dbPath,
    config: makeTestConfig(),
    orchestratorTokenHash: hashToken(ORCH_TOK),
    hubHomeDir: tmpDir,
    launcher,
    git,
    workerRuntime: createTestWorkerRuntime(tmpDir),
    now: clock.now,
    startPeriodicMergeCheck: false,
  });
  const orch = await connectInMemoryMcp(hub, ORCH_TOK, ORCH_TOK);
  return { tmpDir, dbPath, clock, git, launcher, hub, orch, seq: 0 };
}

function reopenHubRaw(
  env: TestHubEnv,
  opts: { git?: FakeHubGitPort; launcher?: FakeLauncherPort } = {},
): {
  hub: HubInstance;
  git: FakeHubGitPort;
  launcher: FakeLauncherPort;
} {
  const git = opts.git ?? env.git;
  const launcher = opts.launcher ?? new FakeLauncherPort(git);
  const hub = createHub({
    dbPath: env.dbPath,
    config: makeTestConfig(),
    orchestratorTokenHash: hashToken(ORCH_TOK),
    hubHomeDir: env.tmpDir,
    launcher,
    git,
    workerRuntime: createTestWorkerRuntime(env.tmpDir),
    now: env.clock.now,
    startPeriodicMergeCheck: false,
  });
  return { hub, git, launcher };
}

async function closeTestEnv(env: TestHubEnv, removeDir = true): Promise<void> {
  await env.orch.close();
  const closing = env.hub.close();
  for (const rec of env.launcher.launched) {
    rec.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
  }
  await closing;
  if (removeDir) {
    rmSync(env.tmpDir, { recursive: true, force: true });
  }
}

async function setupToBuildLaunch(
  env: TestHubEnv,
  suffix: string,
): Promise<{ workNo: WorkNo; buildLaunch: LaunchedWorkerRecord; workBranch: string }> {
  const post = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
    idempotency_key: nextKey(env, `post_${suffix}`),
    project: 'demo',
    requirement: `要件 ${suffix}`,
    acceptance: ['条件'],
  });
  assert.equal(post.outcome, 'accepted');
  if (post.outcome !== 'accepted') throw new Error('post failed');
  const workNo = post.hub.work_no;

  const roster = await callMcpTool(env.orch.client, 'propose_roster', {
    idempotency_key: nextKey(env, `ros_${suffix}`),
    work_no: workNo,
    slots: [
      { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
      { phase: 'build', cli: 'codex', model: 'gpt-5' },
      { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
    ],
  });
  assert.equal(roster.outcome, 'accepted');
  await env.hub.jobs.drainJobs();
  const designLaunch = env.launcher.launched.at(-1);
  assert.ok(designLaunch !== undefined);

  const connD = await connectInMemoryMcp(env.hub, designLaunch.token, ORCH_TOK);
  await callMcpTool(connD.client, 'claim_contract', { idempotency_key: nextKey(env, 'dc') });
  env.launcher.setCloneHead(designLaunch.clonePath, COMMIT_DESIGN_1);
  env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
  env.git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, `# ${suffix}`);
  const dDeliv = await callMcpTool(connD.client, 'submit_deliverable', {
    idempotency_key: nextKey(env, 'dd'),
    target_commit: COMMIT_DESIGN_1,
    report: { summary: 'D', refs: [], verification_done: [], not_verified: [], subagents_used: false },
    design: { doc_path: 'docs/design.md' },
  });
  assert.equal(dDeliv.outcome, 'accepted');
  await connD.close();
  await env.hub.jobs.drainJobs();
  designLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
  await env.hub.jobs.drainJobs();

  const req = await callMcpTool<{ request_id: number }>(env.orch.client, 'submit_approval_request', {
    idempotency_key: nextKey(env, 'areq'),
    work_no: workNo,
    design_commit: COMMIT_DESIGN_1_DELIV,
    design_doc_path: 'docs/design.md',
    key_points: 'K',
    open_questions: [],
    deferred_points: 'N',
  });
  if (req.outcome !== 'accepted') throw new Error('approval request failed');

  const app = await env.hub.stamps.submitDesignApproval(
    {
      decision: 'approve',
      idempotency_key: nextKey(env, 'dapp'),
      work_no: workNo,
      shown_target: {
        design_commit: COMMIT_DESIGN_1_DELIV,
        roster_version: 1,
        approval_request_id: req.hub.request_id,
      },
      answers: [],
      post_build_review: false,
      approval_scope: 'until_merge_declaration',
    },
    SESS,
  );
  assert.equal(app.outcome, 'accepted');
  await env.hub.jobs.drainJobs();
  const buildLaunch = env.launcher.launched.at(-1);
  assert.ok(buildLaunch !== undefined);
  const workBranch = (
    env.hub.db.prepare('SELECT work_branch FROM tickets WHERE work_no = ?').get(workNo) as { work_branch: string }
  ).work_branch;
  return { workNo, buildLaunch, workBranch };
}

async function pauseCurrentTicket(hub: HubInstance, key: string, workNo: WorkNo, reason = '監督一時停止') {
  const row = hub.db.prepare('SELECT state, last_transition_seq FROM tickets WHERE work_no = ?').get(workNo) as {
    state: PauseStampInput['shown_target']['state'];
    last_transition_seq: number;
  };
  const res = await hub.stamps.submitPause(
    {
      idempotency_key: key,
      work_no: workNo,
      reason,
      shown_target: { state: row.state, last_transition_seq: row.last_transition_seq },
    },
    SESS,
  );
  assert.equal(res.outcome, 'accepted', JSON.stringify(res));
  return res;
}

async function resumeTicket(hub: HubInstance, key: string, workNo: WorkNo) {
  const chk = await hub.stamps.getStampCheck(workNo);
  assert.equal(chk.outcome, 'unchanged');
  if (chk.outcome !== 'unchanged') throw new Error('check failed');
  const row = hub.db.prepare('SELECT last_transition_seq FROM tickets WHERE work_no = ?').get(workNo) as {
    last_transition_seq: number;
  };
  const input: ResumeStampInput = {
    idempotency_key: key,
    work_no: workNo,
    shown_target: { state: 'paused', last_transition_seq: row.last_transition_seq },
    shown_clones: chk.hub.clones,
  };
  return await hub.stamps.submitResume(input, SESS);
}

async function cancelTicket(hub: HubInstance, key: string, workNo: WorkNo, reason = '取消し') {
  const chk = await hub.stamps.getStampCheck(workNo);
  assert.equal(chk.outcome, 'unchanged');
  if (chk.outcome !== 'unchanged') throw new Error('check failed');
  const row = hub.db.prepare('SELECT state, last_transition_seq FROM tickets WHERE work_no = ?').get(workNo) as {
    state: CancelStampInput['shown_target']['state'];
    last_transition_seq: number;
  };
  const input: CancelStampInput = {
    idempotency_key: key,
    work_no: workNo,
    reason,
    shown_target: { state: row.state, last_transition_seq: row.last_transition_seq },
    shown_clones: chk.hub.clones,
  };
  return await hub.stamps.submitCancel(input, SESS);
}

describe('Issue 50 C-12〜C-16：納品後処理の回復・移行・遷移停止情報・不達通知', () => {
  it('C-12: 作業ブランチ更新の各分岐（期待旧値/既に新値/第三の値/照会失敗）、再起動残存と No.22 回復、更新直後停止、並行走査の非重複', async () => {
    const env = await createRestartableEnv();
    try {
      // 1) 期待旧値：通常どおり 1回だけ advanceWorkBranch → 検査 → 検収予約が通る
      {
        const { workNo, buildLaunch } = await setupToBuildLaunch(env, 'c12_expected');
        const advBefore = env.git.calls.filter((c) => c.op === 'advanceWorkBranch').length;
        const connB = await connectInMemoryMcp(env.hub, buildLaunch.token, ORCH_TOK);
        await callMcpTool(connB.client, 'claim_contract', { idempotency_key: nextKey(env, 'bc1') });
        env.launcher.setCloneHead(buildLaunch.clonePath, COMMIT_DESIGN_1_DELIV);
        env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1_DELIV, COMMIT_BUILD_1_DELIV);
        await callMcpTool(connB.client, 'submit_deliverable', {
          idempotency_key: nextKey(env, 'bd1'),
          target_commit: COMMIT_DESIGN_1_DELIV,
          report: { summary: 'B1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        });
        await connB.close();
        buildLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
        await env.hub.jobs.drainJobs();
        const advAfter = env.git.calls.filter((c) => c.op === 'advanceWorkBranch').length;
        assert.equal(advAfter, advBefore + 1);
        const deliv = env.hub.db
          .prepare(
            "SELECT id FROM deliveries WHERE ticket_id = (SELECT id FROM tickets WHERE work_no = ?) AND phase = 'build'",
          )
          .get(workNo) as { id: number };
        assert.equal(getDeliveryFollowupState(env.hub.db, deliv.id)?.latestStatus, 'completed');
      }

      // 2) 既に新値：advanceWorkBranch は呼ばれず（回数不変）、検査→検収予約まで重複なく完了
      {
        const { workNo, buildLaunch, workBranch } = await setupToBuildLaunch(env, 'c12_already_new');
        const connB = await connectInMemoryMcp(env.hub, buildLaunch.token, ORCH_TOK);
        await callMcpTool(connB.client, 'claim_contract', { idempotency_key: nextKey(env, 'bc2') });
        env.launcher.setCloneHead(buildLaunch.clonePath, COMMIT_DESIGN_1_DELIV);
        env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1_DELIV, COMMIT_BUILD_1_DELIV);
        // 走査を止めておき、納品前に既に先頭が新値になっている状態を模擬
        env.hub.jobs.setScannerPausedForTest(true);
        await callMcpTool(connB.client, 'submit_deliverable', {
          idempotency_key: nextKey(env, 'bd2'),
          target_commit: COMMIT_DESIGN_1_DELIV,
          report: { summary: 'B2', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        });
        await connB.close();
        buildLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
        env.git.branches.set(workBranch, COMMIT_BUILD_1_DELIV);
        const advBefore = env.git.calls.filter((c) => c.op === 'advanceWorkBranch').length;
        env.hub.jobs.setScannerPausedForTest(false);
        await env.hub.jobs.drainJobs();
        assert.equal(env.git.calls.filter((c) => c.op === 'advanceWorkBranch').length, advBefore);
        const tRow = env.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number };
        assert.equal(
          (
            env.hub.db
              .prepare("SELECT COUNT(*) AS c FROM launch_reservations WHERE ticket_id = ? AND phase = 'accept'")
              .get(tRow.id) as { c: number }
          ).c,
          1,
        );
      }

      // 3) 第三の値：更新せず失敗記録・監督通知・再起動でも残り、原因解消＋一時停止からの No.22 再開で走査が拾う
      {
        const { workNo, buildLaunch, workBranch } = await setupToBuildLaunch(env, 'c12_third');
        const connB = await connectInMemoryMcp(env.hub, buildLaunch.token, ORCH_TOK);
        await callMcpTool(connB.client, 'claim_contract', { idempotency_key: nextKey(env, 'bc3') });
        env.launcher.setCloneHead(buildLaunch.clonePath, COMMIT_DESIGN_1_DELIV);
        env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1_DELIV, COMMIT_BUILD_1_DELIV);
        env.git.branches.set(workBranch, COMMIT_MERGE_1);
        const advBefore = env.git.calls.filter((c) => c.op === 'advanceWorkBranch').length;
        await callMcpTool(connB.client, 'submit_deliverable', {
          idempotency_key: nextKey(env, 'bd3'),
          target_commit: COMMIT_DESIGN_1_DELIV,
          report: { summary: 'B3', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        });
        await connB.close();
        buildLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
        await env.hub.jobs.drainJobs();

        assert.equal(env.git.calls.filter((c) => c.op === 'advanceWorkBranch').length, advBefore);
        assert.equal(env.git.branches.get(workBranch), COMMIT_MERGE_1);
        const tRow = env.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number };
        const deliv = env.hub.db
          .prepare("SELECT id FROM deliveries WHERE ticket_id = ? AND phase = 'build' ORDER BY id DESC LIMIT 1")
          .get(tRow.id) as { id: number };
        const st = getDeliveryFollowupState(env.hub.db, deliv.id);
        assert.equal(st?.latestStatus, 'failed');
        assert.equal(st?.latestCondition, 'unexpected_branch_head');
        const noticeCount = (
          env.hub.db
            .prepare(
              "SELECT COUNT(*) AS c FROM posts WHERE ticket_id = ? AND kind = 'notice' AND to_json LIKE '%supervisor%'",
            )
            .get(tRow.id) as { c: number }
        ).c;
        assert.ok(noticeCount >= 1);

        // 再起動しても失敗・一時停止は残ったまま
        const r1 = reopenHubRaw(env);
        await r1.hub.jobs.drainJobs();
        assert.equal(getDeliveryFollowupState(r1.hub.db, deliv.id)?.latestStatus, 'failed');
        assert.equal(
          (r1.hub.db.prepare('SELECT state FROM tickets WHERE id = ?').get(tRow.id) as { state: string }).state,
          'paused',
        );

        // 監督がブランチ先頭を戻して No.22 再開すると、後処理が waiting になり走査が拾う
        r1.git.branches.set(workBranch, COMMIT_DESIGN_1_DELIV);
        const res3 = await resumeTicket(r1.hub, nextKey(env, 'r3'), workNo);
        assert.equal(res3.outcome, 'accepted');
        await r1.hub.jobs.drainJobs();
        assert.equal(getDeliveryFollowupState(r1.hub.db, deliv.id)?.latestStatus, 'completed');
        assert.equal(r1.git.branches.get(workBranch), COMMIT_BUILD_1_DELIV);
        assert.equal(
          (
            r1.hub.db
              .prepare("SELECT COUNT(*) AS c FROM launch_reservations WHERE ticket_id = ? AND phase = 'accept'")
              .get(tRow.id) as { c: number }
          ).c,
          1,
        );
        for (const l of r1.launcher.launched) l.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
        await r1.hub.close();
      }

      // 4) branchHead 照会失敗：更新せず失敗記録・通知、原因解消＋No.22 再開で成功
      {
        const { workNo, buildLaunch, workBranch } = await setupToBuildLaunch(env, 'c12_bh_fail');
        const connB = await connectInMemoryMcp(env.hub, buildLaunch.token, ORCH_TOK);
        await callMcpTool(connB.client, 'claim_contract', { idempotency_key: nextKey(env, 'bc4') });
        env.launcher.setCloneHead(buildLaunch.clonePath, COMMIT_DESIGN_1_DELIV);
        env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1_DELIV, COMMIT_BUILD_1_DELIV);
        const origBranchHead = env.git.branchHead.bind(env.git);
        let failHead = true;
        env.git.branchHead = async (req) => {
          if (failHead && req.branch === workBranch) {
            throw new Error('git branchHead error');
          }
          return origBranchHead(req);
        };
        try {
          await callMcpTool(connB.client, 'submit_deliverable', {
            idempotency_key: nextKey(env, 'bd4'),
            target_commit: COMMIT_DESIGN_1_DELIV,
            report: { summary: 'B4', refs: [], verification_done: [], not_verified: [], subagents_used: false },
          });
          await connB.close();
          buildLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
          await env.hub.jobs.drainJobs();

          const tRow = env.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number };
          const deliv = env.hub.db
            .prepare("SELECT id FROM deliveries WHERE ticket_id = ? AND phase = 'build' ORDER BY id DESC LIMIT 1")
            .get(tRow.id) as { id: number };
          assert.equal(getDeliveryFollowupState(env.hub.db, deliv.id)?.latestStatus, 'failed');
          assert.equal(getDeliveryFollowupState(env.hub.db, deliv.id)?.latestCondition, 'branch_head_failed');
          assert.equal(
            (env.hub.db.prepare('SELECT state FROM tickets WHERE id = ?').get(tRow.id) as { state: string }).state,
            'paused',
          );

          failHead = false;
          const res4 = await resumeTicket(env.hub, nextKey(env, 'r4'), workNo);
          assert.equal(res4.outcome, 'accepted');
          await env.hub.jobs.drainJobs();
          assert.equal(getDeliveryFollowupState(env.hub.db, deliv.id)?.latestStatus, 'completed');
        } finally {
          failHead = false;
          env.git.branchHead = origBranchHead;
        }
      }

      // 5) Git 更新直後・結果記録前の停止 ＋ 再起動後の並行走査でも重複しない
      {
        const env5 = await createRestartableEnv();
        let resolvePostUpdateGate = (): void => {};
        try {
          const { workNo, buildLaunch, workBranch } = await setupToBuildLaunch(env5, 'c12_mid_stop');
          const connB = await connectInMemoryMcp(env5.hub, buildLaunch.token, ORCH_TOK);
          await callMcpTool(connB.client, 'claim_contract', { idempotency_key: nextKey(env5, 'bc5') });
          env5.launcher.setCloneHead(buildLaunch.clonePath, COMMIT_DESIGN_1_DELIV);
          env5.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1_DELIV, COMMIT_BUILD_1_DELIV);
          env5.hub.jobs.setScannerPausedForTest(true);
          await callMcpTool(connB.client, 'submit_deliverable', {
            idempotency_key: nextKey(env5, 'bd5'),
            target_commit: COMMIT_DESIGN_1_DELIV,
            report: { summary: 'B5', refs: [], verification_done: [], not_verified: [], subagents_used: false },
          });
          await connB.close();
          // 製造担当は納品後終了済みにしておく（再起動後に accepting のまま並行走査を試すため）
          buildLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });

          // advanceWorkBranch が新値へ更新した直後の再読出しを止める
          let releaseUpdateCalled!: () => void;
          const updateCalled = new Promise<void>((r) => {
            releaseUpdateCalled = r;
          });
          const postUpdateGate = new Promise<void>((r) => {
            resolvePostUpdateGate = r;
          });
          const origBranchHead = env5.git.branchHead.bind(env5.git);
          env5.git.branchHead = async (req) => {
            const h = await origBranchHead(req);
            if (req.branch === workBranch && h === COMMIT_BUILD_1_DELIV) {
              releaseUpdateCalled();
              await postUpdateGate;
            }
            return h;
          };
          env5.hub.jobs.setScannerPausedForTest(false);
          await updateCalled;

          // Git には新値が入っているが、台帳の delivery_followup はまだ waiting
          assert.equal(env5.git.branches.get(workBranch), COMMIT_BUILD_1_DELIV);
          const tRow = env5.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number };
          const deliv = env5.hub.db
            .prepare("SELECT id FROM deliveries WHERE ticket_id = ? AND phase = 'build' ORDER BY id DESC LIMIT 1")
            .get(tRow.id) as { id: number };
          assert.equal(getDeliveryFollowupState(env5.hub.db, deliv.id)?.latestStatus, 'waiting');

          // 古いハブを close せず別ハブで再起動し、並行走査を走らせる
          env5.git.branchHead = origBranchHead;
          const advCallsBefore = env5.git.calls.filter((c) => c.op === 'advanceWorkBranch').length;
          const r5 = reopenHubRaw(env5, { git: env5.git });
          try {
            r5.hub.jobs.notifyDeliveryFollowupScanner();
            r5.hub.jobs.notifyDeliveryFollowupScanner();
            await r5.hub.jobs.drainJobs();
            // 既に新値なので advanceWorkBranch は再実行されず、検査・検収予約ともに 1件だけ
            assert.equal(env5.git.calls.filter((c) => c.op === 'advanceWorkBranch').length, advCallsBefore);
            assert.equal(getDeliveryFollowupState(r5.hub.db, deliv.id)?.latestStatus, 'completed');
            assert.equal(
              (
                r5.hub.db.prepare('SELECT COUNT(*) AS c FROM check_runs WHERE delivery_id = ?').get(deliv.id) as {
                  c: number;
                }
              ).c,
              1,
            );
            assert.equal(
              (
                r5.hub.db
                  .prepare("SELECT COUNT(*) AS c FROM launch_reservations WHERE ticket_id = ? AND phase = 'accept'")
                  .get(tRow.id) as { c: number }
              ).c,
              1,
            );
          } finally {
            for (const l of r5.launcher.launched) l.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
            await r5.hub.close();
          }
        } finally {
          resolvePostUpdateGate();
          await closeTestEnv(env5);
        }
      }
    } finally {
      await closeTestEnv(env);
    }
  });

  it('C-13: 検査行作成前・run-checks途中・結果確定前後の中断、確認前再開拒否と確認後新検査、結果0有効/NULL無効、別納品非混同', async () => {
    const env = await createRestartableEnv();
    try {
      // 1) 検査行作成前の中断（sendToMirror 中で停止）→ 再起動後に 1回だけ check_runs が作られて進む
      {
        const env1 = await createRestartableEnv();
        let releaseMirror!: () => void;
        try {
          const { workNo, buildLaunch } = await setupToBuildLaunch(env1, 'c13_pre_row');
          const connB = await connectInMemoryMcp(env1.hub, buildLaunch.token, ORCH_TOK);
          await callMcpTool(connB.client, 'claim_contract', { idempotency_key: nextKey(env1, 'bc1') });
          env1.launcher.setCloneHead(buildLaunch.clonePath, COMMIT_DESIGN_1_DELIV);
          env1.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1_DELIV, COMMIT_BUILD_1_DELIV);
          const origSend = env1.git.sendToMirror.bind(env1.git);
          let enteredMirror!: () => void;
          const mirrorEntered = new Promise<void>((r) => {
            enteredMirror = r;
          });
          const mirrorGate = new Promise<void>((r) => {
            releaseMirror = r;
          });
          env1.git.sendToMirror = async (req) => {
            enteredMirror();
            await mirrorGate;
            return origSend(req);
          };
          await callMcpTool(connB.client, 'submit_deliverable', {
            idempotency_key: nextKey(env1, 'bd1'),
            target_commit: COMMIT_DESIGN_1_DELIV,
            report: { summary: 'B1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
          });
          await connB.close();
          buildLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
          await mirrorEntered;

          const tRow = env1.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number };
          assert.equal(
            (
              env1.hub.db.prepare('SELECT COUNT(*) AS c FROM check_runs WHERE ticket_id = ?').get(tRow.id) as {
                c: number;
              }
            ).c,
            0,
          );

          env1.git.sendToMirror = origSend;
          const r1 = reopenHubRaw(env1);
          try {
            await r1.hub.jobs.drainJobs();
            assert.equal(
              (
                r1.hub.db.prepare('SELECT COUNT(*) AS c FROM check_runs WHERE ticket_id = ?').get(tRow.id) as {
                  c: number;
                }
              ).c,
              1,
            );
            assert.equal(r1.launcher.launched.length, 1);
          } finally {
            for (const l of r1.launcher.launched) l.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
            await r1.hub.close();
          }
        } finally {
          releaseMirror?.();
          await closeTestEnv(env1);
        }
      }

      // 2) run-checks 途中の中断 → interrupted で閉じて確認前拒否、confirmProcessEnded 後の No.22 で新しい検査番号で実行
      // 3) 確定済み all_required_ok=0（不合格でも有効）や NULL（無効）、同じコミットの別納品非混同
      {
        const env2 = await createRestartableEnv();
        let releaseChecks!: () => void;
        try {
          const { workNo, buildLaunch } = await setupToBuildLaunch(env2, 'c13_mid_checks');
          const connB = await connectInMemoryMcp(env2.hub, buildLaunch.token, ORCH_TOK);
          await callMcpTool(connB.client, 'claim_contract', { idempotency_key: nextKey(env2, 'bc2') });
          env2.launcher.setCloneHead(buildLaunch.clonePath, COMMIT_DESIGN_1_DELIV);
          env2.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1_DELIV, COMMIT_BUILD_1_DELIV);

          let checksEntered!: () => void;
          const entered = new Promise<void>((r) => {
            checksEntered = r;
          });
          const checksGate = new Promise<void>((r) => {
            releaseChecks = r;
          });
          const origRunChecks = env2.launcher.runChecks.bind(env2.launcher);
          env2.launcher.runChecks = async (req) => {
            checksEntered();
            await checksGate;
            return origRunChecks(req);
          };

          await callMcpTool(connB.client, 'submit_deliverable', {
            idempotency_key: nextKey(env2, 'bd2'),
            target_commit: COMMIT_DESIGN_1_DELIV,
            report: { summary: 'B2', refs: [], verification_done: [], not_verified: [], subagents_used: false },
          });
          await connB.close();
          buildLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
          await entered;

          const tRow = env2.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number };
          const deliv = env2.hub.db
            .prepare("SELECT id FROM deliveries WHERE ticket_id = ? AND phase = 'build'")
            .get(tRow.id) as { id: number };
          const firstCheckRow = env2.hub.db
            .prepare('SELECT id FROM check_runs WHERE delivery_id = ?')
            .get(deliv.id) as {
            id: number;
          };

          // close なしで別インスタンス再起動
          env2.clock.advanceMs(5000);
          const r2 = reopenHubRaw(env2);
          try {
            const cInterrupted = r2.hub.db
              .prepare(
                'SELECT ended_at, interrupted_at, all_required_ok, end_confirmed_at FROM check_runs WHERE id = ?',
              )
              .get(firstCheckRow.id) as {
              ended_at: string | null;
              interrupted_at: string | null;
              all_required_ok: number | null;
              end_confirmed_at: string | null;
            };
            assert.notEqual(cInterrupted.ended_at, null);
            assert.notEqual(cInterrupted.interrupted_at, null);
            assert.equal(cInterrupted.all_required_ok, null);
            assert.equal(cInterrupted.end_confirmed_at, null);
            // NULL 結果は有効な検査結果に数えない
            assert.equal(hasValidCheckRunForDelivery(r2.hub.db, tRow.id, deliv.id, COMMIT_BUILD_1_DELIV, true), false);

            // 確認前は checks_unfinished（検査番号付き）で再開不可
            const resBefore = await resumeTicket(r2.hub, nextKey(env2, 'res_before_chk'), workNo);
            assert.equal(resBefore.outcome, 'rejected');
            if (resBefore.outcome === 'rejected') {
              assert.equal(resBefore.rejection.condition, 'checks_unfinished');
              assert.ok(resBefore.rejection.message.includes(`#${firstCheckRow.id}`));
            }

            // check_run 終了確認 → No.22 再開 → 新しい検査番号で完了
            const conf = confirmProcessEnded(r2.hub.db, {
              target: { kind: 'check_run', checkRunId: firstCheckRow.id },
              confirmedByUid: 1000,
              now: env2.clock.now(),
            });
            assert.equal(conf.ok, true);
            r2.launcher.checkItemsFailMode = true; // 今度は結果 0（必須検査 NG）で確定させる
            const resAfter = await resumeTicket(r2.hub, nextKey(env2, 'res_after_chk'), workNo);
            assert.equal(resAfter.outcome, 'accepted');
            await r2.hub.jobs.drainJobs();

            const runs = r2.hub.db
              .prepare('SELECT id, all_required_ok FROM check_runs WHERE delivery_id = ? ORDER BY id ASC')
              .all(deliv.id) as Array<{ id: number; all_required_ok: number | null }>;
            assert.equal(runs.length, 2);
            assert.equal(runs[0]?.all_required_ok, null);
            assert.equal(runs[1]?.all_required_ok, 0);
            assert.ok((runs[1]?.id ?? 0) > firstCheckRow.id);
            // all_required_ok=0 も有効な検査結果として扱う
            assert.equal(hasValidCheckRunForDelivery(r2.hub.db, tRow.id, deliv.id, COMMIT_BUILD_1_DELIV, true), true);

            // すでに有効な結果=0 があるため、一時停止→再開を再度かけても新しい check_run は増えない
            await pauseCurrentTicket(r2.hub, nextKey(env2, 'p_zero'), workNo, '結果0確認');
            const resZero = await resumeTicket(r2.hub, nextKey(env2, 'r_zero'), workNo);
            assert.equal(resZero.outcome, 'accepted');
            await r2.hub.jobs.drainJobs();
            assert.equal(
              (
                r2.hub.db.prepare('SELECT COUNT(*) AS c FROM check_runs WHERE delivery_id = ?').get(deliv.id) as {
                  c: number;
                }
              ).c,
              2,
            );

            // 同じコミットでも別納品 (delivery_id 違い) の結果を混ぜないこと：
            // 検収で building へ差し戻し、新しい納品に同コミットの別納品 check_run が既にある状態を仮定しても false
            const acceptLaunch = r2.launcher.launched.at(-1);
            assert.ok(acceptLaunch !== undefined);
            const connA = await connectInMemoryMcp(r2.hub, acceptLaunch.token, ORCH_TOK);
            await callMcpTool(connA.client, 'claim_contract', { idempotency_key: nextKey(env2, 'ac') });
            const vFail = await callMcpTool(connA.client, 'submit_verdict', {
              idempotency_key: nextKey(env2, 'avf'),
              verdict: 'fail',
              findings: [{ title: '修正要', detail: '再納品する' }],
              proposed_return: 'building',
            });
            assert.equal(vFail.outcome, 'accepted');
            await connA.close();
            acceptLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
            await r2.hub.jobs.drainJobs();

            // 統括が decide_return で building へ差し戻す（No.11）と 製造2回目が起動する
            const orch2 = await connectInMemoryMcp(r2.hub, ORCH_TOK, ORCH_TOK);
            const retRes = await callMcpTool(orch2.client, 'decide_return', {
              idempotency_key: nextKey(env2, 'dec_ret'),
              work_no: workNo,
              return_to: 'building',
            });
            assert.equal(retRes.outcome, 'accepted');
            await orch2.close();
            await r2.hub.jobs.drainJobs();

            const buildLaunch2 = r2.launcher.launched.at(-1);
            assert.ok(buildLaunch2 !== undefined && buildLaunch2.launchId !== acceptLaunch.launchId);
            const connB2 = await connectInMemoryMcp(r2.hub, buildLaunch2.token, ORCH_TOK);
            const cl2 = await callMcpTool(connB2.client, 'claim_contract', {
              idempotency_key: nextKey(env2, 'bc_ret'),
            });
            assert.ok(cl2.outcome === 'accepted' || cl2.outcome === 'unchanged');
            r2.launcher.setCloneHead(buildLaunch2.clonePath, COMMIT_BUILD_1_DELIV);
            r2.launcher.nextDeliveryMap.set(COMMIT_BUILD_1_DELIV, COMMIT_BUILD_2_DELIV);
            // もし旧納品 deliv.id に COMMIT_BUILD_2_DELIV の check_run が存在していても別納品には流用されない
            r2.hub.db
              .prepare(
                `INSERT INTO check_runs (ticket_id, target_commit, os_user, all_required_ok, started_at, ended_at, delivery_id)
                 VALUES (?, ?, 'noraneko-worker', 1, ?, ?, ?)`,
              )
              .run(tRow.id, COMMIT_BUILD_2_DELIV, env2.clock.now(), env2.clock.now(), deliv.id);
            r2.launcher.checkItemsFailMode = false;
            const d2Res = await callMcpTool(connB2.client, 'submit_deliverable', {
              idempotency_key: nextKey(env2, 'bd_ret'),
              target_commit: COMMIT_BUILD_1_DELIV,
              report: { summary: 'B2nd', refs: [], verification_done: [], not_verified: [], subagents_used: false },
            });
            assert.equal(d2Res.outcome, 'accepted');
            await connB2.close();
            buildLaunch2.resolveExit?.({ type: 'exit', code: 0, signal: null });
            await r2.hub.jobs.drainJobs();

            const deliv2 = r2.hub.db
              .prepare("SELECT id FROM deliveries WHERE ticket_id = ? AND phase = 'build' ORDER BY id DESC LIMIT 1")
              .get(tRow.id) as { id: number };
            assert.notEqual(deliv2.id, deliv.id);
            assert.equal(
              (
                r2.hub.db.prepare('SELECT COUNT(*) AS c FROM check_runs WHERE delivery_id = ?').get(deliv2.id) as {
                  c: number;
                }
              ).c,
              1,
            );
          } finally {
            for (const l of r2.launcher.launched) l.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
            await r2.hub.close();
          }
        } finally {
          releaseChecks?.();
          await closeTestEnv(env2);
        }
      }

      // 4) 結果確定直後の中断（check_runs 確定済みだが followup 記録がまだ waiting で中断）→ 再検査せず完了・予約だけ実行
      {
        const env3 = await createRestartableEnv();
        try {
          const { workNo, buildLaunch, workBranch } = await setupToBuildLaunch(env3, 'c13_post_confirm');
          const connB = await connectInMemoryMcp(env3.hub, buildLaunch.token, ORCH_TOK);
          await callMcpTool(connB.client, 'claim_contract', { idempotency_key: nextKey(env3, 'bc3') });
          env3.launcher.setCloneHead(buildLaunch.clonePath, COMMIT_DESIGN_1_DELIV);
          env3.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1_DELIV, COMMIT_BUILD_1_DELIV);
          env3.hub.jobs.setScannerPausedForTest(true);
          await callMcpTool(connB.client, 'submit_deliverable', {
            idempotency_key: nextKey(env3, 'bd3'),
            target_commit: COMMIT_DESIGN_1_DELIV,
            report: { summary: 'B3', refs: [], verification_done: [], not_verified: [], subagents_used: false },
          });
          await connB.close();
          buildLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
          env3.git.branches.set(workBranch, COMMIT_BUILD_1_DELIV);
          const tRow = env3.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number };
          const deliv = env3.hub.db
            .prepare("SELECT id FROM deliveries WHERE ticket_id = ? AND phase = 'build'")
            .get(tRow.id) as { id: number };
          const tNow = env3.clock.now();
          env3.hub.db
            .prepare(
              `INSERT INTO check_runs (ticket_id, target_commit, os_user, all_required_ok, started_at, ended_at, delivery_id)
               VALUES (?, ?, 'noraneko-worker', 1, ?, ?, ?)`,
            )
            .run(tRow.id, COMMIT_BUILD_1_DELIV, tNow, tNow, deliv.id);

          const r3 = reopenHubRaw(env3);
          try {
            await r3.hub.jobs.drainJobs();
            assert.equal(r3.launcher.calls.filter((c) => c.op === 'runChecks').length, 0);
            assert.equal(getDeliveryFollowupState(r3.hub.db, deliv.id)?.latestStatus, 'completed');
            assert.equal(
              (
                r3.hub.db
                  .prepare("SELECT COUNT(*) AS c FROM launch_reservations WHERE ticket_id = ? AND phase = 'accept'")
                  .get(tRow.id) as { c: number }
              ).c,
              1,
            );
          } finally {
            for (const l of r3.launcher.launched) l.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
            await r3.hub.close();
          }
        } finally {
          await closeTestEnv(env3);
        }
      }
    } finally {
      await closeTestEnv(env);
    }
  });

  it('C-14: 旧版の更新失敗・中断検査・検査済み履歴での起動（後処理非合成・取消し可）、新版の後処理完了と一時停止・取消しの競合（閉鎖予約の非復活）', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-c14-'));
    try {
      // 1) 旧版2 の更新失敗・開いた検査・通常検査済み履歴を持つ台帳を版3へ移行・起動
      const v2Path = path.join(tmpDir, 'v2-c14.db');
      const raw2 = new DatabaseSync(v2Path);
      raw2.exec('PRAGMA foreign_keys = OFF;');
      const v2Ddl = LEDGER_DDL.filter(
        (d) => !d.includes('launch_reservations') && !d.includes('launch_end_unconfirmed') && !d.includes('hub_runs'),
      ).map((d) => d.replace(/,\n {2}delivery_id[\s\S]*?STRICT;/, '\n) STRICT;'));
      for (const ddl of v2Ddl) raw2.exec(ddl);
      const t0 = '2026-12-09T00:00:00.000Z';
      raw2.exec(`
        INSERT INTO projects (id, name, repo_path, default_base_branch, operation_mode, supervisor_git_name, supervisor_git_email, created_at)
        VALUES (1, 'demo', '/repo', 'main', 'trial', 'S', 's@example.invalid', '${t0}');
        INSERT INTO tickets (id, project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by, state, route, return_count, paused_from_state, pause_reasons_json, last_transition_seq, accepted_commit, approval_scope, created_at, updated_at)
        VALUES
          (1, 1, 1, 'NRK-0000101', 'r1', '[]', 'main', 'noraneko/NRK-0000101', 'orchestrator', 'accepting', 'normal', 0, NULL, '[]', 2, NULL, 'until_merge_declaration', '${t0}', '${t0}'),
          (2, 1, 2, 'NRK-0000102', 'r2', '[]', 'main', 'noraneko/NRK-0000102', 'orchestrator', 'accepting', 'normal', 0, NULL, '[]', 3, '${COMMIT_BUILD_1_DELIV}', 'until_merge_declaration', '${t0}', '${t0}');
        INSERT INTO transitions (seq, ticket_id, ticket_seq, transition_no, operation, from_state, to_state, from_route, to_route, from_return_count, to_return_count, actor_kind, actor_ref, at)
        VALUES (2, 1, 1, 1, 'post_contract', NULL, 'accepting', NULL, 'normal', NULL, 0, 'orchestrator', 'orchestrator', '${t0}'),
               (3, 2, 1, 1, 'post_contract', NULL, 'accepting', NULL, 'normal', NULL, 0, 'orchestrator', 'orchestrator', '${t0}');
        INSERT INTO check_runs (id, ticket_id, target_commit, os_user, all_required_ok, started_at, ended_at)
        VALUES
          (10, 1, '${COMMIT_BUILD_1_DELIV}', 'noraneko-worker', NULL, '${t0}', NULL),
          (11, 2, '${COMMIT_BUILD_1_DELIV}', 'noraneko-worker', 1, '${t0}', '${t0}');
        INSERT INTO operation_log (at, caller_kind, caller_ref, operation, target, result, reject_category, detail)
        VALUES ('${t0}', 'hub', 'hub', 'advance_work_branch', 'ticket:1', 'rejected', 'transient', '{"condition":"branch_head_mismatch","expected_commit":"${COMMIT_BUILD_1_DELIV}","observed_commit":null}');
        PRAGMA user_version = 2;
        PRAGMA foreign_keys = ON;
      `);
      raw2.close();

      const git = new FakeHubGitPort();
      const launcher = new FakeLauncherPort(git);
      const hub = createHub({
        dbPath: v2Path,
        config: makeTestConfig(),
        orchestratorTokenHash: hashToken(ORCH_TOK),
        hubHomeDir: tmpDir,
        launcher,
        git,
        workerRuntime: createTestWorkerRuntime(tmpDir),
        now: () => '2026-12-12T03:00:00.000Z',
        startPeriodicMergeCheck: false,
      });
      try {
        await hub.jobs.drainJobs();
        assert.equal(git.calls.length, 0);
        assert.equal(launcher.calls.length, 0);
        // 旧版の中断検査や失敗から delivery_followup や再開候補を合成しない
        assert.equal(
          (
            hub.db.prepare("SELECT COUNT(*) AS c FROM operation_log WHERE operation = 'delivery_followup'").get() as {
              c: number;
            }
          ).c,
          0,
        );
        // 旧版の中断検査を抱えたチケットも既存の取消しで終了でき、検査済み履歴 (id=11) は保たれる
        const c1 = await cancelTicket(hub, 'c14_cancel_old_1', 'NRK-0000101', '旧失敗チケット取消し');
        assert.equal(c1.outcome, 'accepted', JSON.stringify(c1));
        assert.equal(
          (hub.db.prepare('SELECT state FROM tickets WHERE id = 1').get() as { state: string }).state,
          'cancelled',
        );
        const oldDoneCheck = hub.db.prepare('SELECT all_required_ok, ended_at FROM check_runs WHERE id = 11').get() as {
          all_required_ok: number;
          ended_at: string;
        };
        assert.equal(oldDoneCheck.all_required_ok, 1);
        assert.equal(oldDoneCheck.ended_at, t0);
      } finally {
        await hub.close();
      }

      // 2) 新版の処理完了と一時停止・取消しの競合（閉じた予約は復活しない）
      const env = await createRestartableEnv();
      let releaseChecks!: () => void;
      try {
        // 2-A) 一時停止との競合：検査中に一時停止 → 完了時に検収予約せず監督通知 → 再起動しても閉じた予約は復活しない
        {
          const { workNo, buildLaunch } = await setupToBuildLaunch(env, 'c14_race_pause');
          const connB = await connectInMemoryMcp(env.hub, buildLaunch.token, ORCH_TOK);
          await callMcpTool(connB.client, 'claim_contract', { idempotency_key: nextKey(env, 'bc_p') });
          env.launcher.setCloneHead(buildLaunch.clonePath, COMMIT_DESIGN_1_DELIV);
          env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1_DELIV, COMMIT_BUILD_1_DELIV);

          let entered!: () => void;
          const enteredP = new Promise<void>((r) => {
            entered = r;
          });
          const gate = new Promise<void>((r) => {
            releaseChecks = r;
          });
          const origRun = env.launcher.runChecks.bind(env.launcher);
          env.launcher.runChecks = async (req) => {
            entered();
            await gate;
            return origRun(req);
          };

          await callMcpTool(connB.client, 'submit_deliverable', {
            idempotency_key: nextKey(env, 'bd_p'),
            target_commit: COMMIT_DESIGN_1_DELIV,
            report: { summary: 'BP', refs: [], verification_done: [], not_verified: [], subagents_used: false },
          });
          await connB.close();
          buildLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
          await enteredP;

          await pauseCurrentTicket(env.hub, nextKey(env, 'pause_mid'), workNo, '処理中停止');
          releaseChecks();
          env.launcher.runChecks = origRun;
          await env.hub.jobs.drainJobs();

          const tRow = env.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number };
          const deliv = env.hub.db
            .prepare("SELECT id FROM deliveries WHERE ticket_id = ? AND phase = 'build'")
            .get(tRow.id) as { id: number };
          assert.equal(getDeliveryFollowupState(env.hub.db, deliv.id)?.latestStatus, 'completed');
          assert.equal(
            (
              env.hub.db
                .prepare("SELECT COUNT(*) AS c FROM launch_reservations WHERE ticket_id = ? AND phase = 'accept'")
                .get(tRow.id) as { c: number }
            ).c,
            0,
          );

          const r = reopenHubRaw(env);
          await r.hub.jobs.drainJobs();
          assert.equal(
            (
              r.hub.db
                .prepare("SELECT COUNT(*) AS c FROM launch_reservations WHERE ticket_id = ? AND phase = 'accept'")
                .get(tRow.id) as { c: number }
            ).c,
            0,
          );
          await r.hub.close();
        }

        // 2-B) 取消しとの競合：検査中に取消し → 完了しても予約を作らず、閉じた予約も復活しない
        {
          const { workNo, buildLaunch } = await setupToBuildLaunch(env, 'c14_race_cancel');
          const connB = await connectInMemoryMcp(env.hub, buildLaunch.token, ORCH_TOK);
          await callMcpTool(connB.client, 'claim_contract', { idempotency_key: nextKey(env, 'bc_c') });
          env.launcher.setCloneHead(buildLaunch.clonePath, COMMIT_DESIGN_1_DELIV);
          env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1_DELIV, COMMIT_BUILD_1_DELIV);

          let entered!: () => void;
          const enteredP = new Promise<void>((r) => {
            entered = r;
          });
          const gate = new Promise<void>((r) => {
            releaseChecks = r;
          });
          const origRun = env.launcher.runChecks.bind(env.launcher);
          env.launcher.runChecks = async (req) => {
            entered();
            await gate;
            return origRun(req);
          };

          await callMcpTool(connB.client, 'submit_deliverable', {
            idempotency_key: nextKey(env, 'bd_c'),
            target_commit: COMMIT_DESIGN_1_DELIV,
            report: { summary: 'BC', refs: [], verification_done: [], not_verified: [], subagents_used: false },
          });
          await connB.close();
          buildLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
          await enteredP;

          const can = await cancelTicket(env.hub, nextKey(env, 'cancel_mid'), workNo, '処理中取消し');
          assert.equal(can.outcome, 'accepted');
          releaseChecks();
          env.launcher.runChecks = origRun;
          await env.hub.jobs.drainJobs();

          const tRow = env.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number };
          const deliv = env.hub.db
            .prepare("SELECT id FROM deliveries WHERE ticket_id = ? AND phase = 'build'")
            .get(tRow.id) as { id: number };
          assert.equal(getDeliveryFollowupState(env.hub.db, deliv.id)?.latestStatus, 'cancelled');
          assert.equal(
            (
              env.hub.db
                .prepare("SELECT COUNT(*) AS c FROM launch_reservations WHERE ticket_id = ? AND phase = 'accept'")
                .get(tRow.id) as { c: number }
            ).c,
            0,
          );
        }
      } finally {
        releaseChecks?.();
        await closeTestEnv(env);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('C-15: 通常の No.20・起動時の No.20・No.22・停止からの No.24 の from_paused_json / to_paused_json、理由追加の1回記録、旧遷移 NULL 保持', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-c15-'));
    try {
      // 旧版2 移行後の既存遷移が NULL のまま保たれることも同じ流れで確認
      const env = await createRestartableEnv({ tmpDir });
      try {
        // 1) 通常の No.20 → No.22 再開 → No.20 → No.24 取消し
        const post1 = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
          idempotency_key: nextKey(env, 'c15_p1'),
          project: 'demo',
          requirement: 'c15-1',
          acceptance: ['ok'],
        });
        if (post1.outcome !== 'accepted') throw new Error('p1');
        const w1 = post1.hub.work_no;
        await callMcpTool(env.orch.client, 'propose_roster', {
          idempotency_key: nextKey(env, 'c15_r1'),
          work_no: w1,
          slots: [
            { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
            { phase: 'build', cli: 'codex', model: 'gpt-5' },
            { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
          ],
        });
        await env.hub.jobs.drainJobs();

        await pauseCurrentTicket(env.hub, nextKey(env, 'c15_pause1'), w1, '通常停止1');
        await env.hub.jobs.drainJobs();
        const t20 = env.hub.db
          .prepare(
            'SELECT transition_no, from_paused_json, to_paused_json FROM transitions WHERE ticket_id = (SELECT id FROM tickets WHERE work_no = ?) ORDER BY seq DESC LIMIT 1',
          )
          .get(w1) as { transition_no: number; from_paused_json: string | null; to_paused_json: string | null };
        assert.equal(t20.transition_no, 20);
        assert.equal(t20.from_paused_json, null);
        assert.deepEqual(JSON.parse(t20.to_paused_json ?? 'null'), {
          paused_from_state: 'opened',
          pause_reasons: ['supervisor'],
        });

        const res1 = await resumeTicket(env.hub, nextKey(env, 'c15_res1'), w1);
        assert.equal(res1.outcome, 'accepted');
        const t22 = env.hub.db
          .prepare(
            'SELECT transition_no, from_paused_json, to_paused_json FROM transitions WHERE ticket_id = (SELECT id FROM tickets WHERE work_no = ?) ORDER BY seq DESC LIMIT 1',
          )
          .get(w1) as { transition_no: number; from_paused_json: string | null; to_paused_json: string | null };
        assert.equal(t22.transition_no, 22);
        assert.deepEqual(JSON.parse(t22.from_paused_json ?? 'null'), {
          paused_from_state: 'opened',
          pause_reasons: ['supervisor'],
        });
        assert.equal(t22.to_paused_json, null);

        await env.hub.jobs.drainJobs();
        await pauseCurrentTicket(env.hub, nextKey(env, 'c15_pause2'), w1, '取消前停止');
        await env.hub.jobs.drainJobs();
        const can1 = await cancelTicket(env.hub, nextKey(env, 'c15_cancel1'), w1, '停止から取消');
        assert.equal(can1.outcome, 'accepted');
        const t24 = env.hub.db
          .prepare(
            'SELECT transition_no, from_paused_json, to_paused_json FROM transitions WHERE ticket_id = (SELECT id FROM tickets WHERE work_no = ?) ORDER BY seq DESC LIMIT 1',
          )
          .get(w1) as { transition_no: number; from_paused_json: string | null; to_paused_json: string | null };
        assert.equal(t24.transition_no, 24);
        assert.deepEqual(JSON.parse(t24.from_paused_json ?? 'null'), {
          paused_from_state: 'opened',
          pause_reasons: ['supervisor'],
        });
        assert.equal(t24.to_paused_json, null);

        // 2) 起動時の No.20 ＋ 停止中の理由追加（操作記録1回のみ）
        const post2 = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
          idempotency_key: nextKey(env, 'c15_p2'),
          project: 'demo',
          requirement: 'c15-2',
          acceptance: ['ok'],
        });
        if (post2.outcome !== 'accepted') throw new Error('p2');
        const w2 = post2.hub.work_no;
        await callMcpTool(env.orch.client, 'propose_roster', {
          idempotency_key: nextKey(env, 'c15_r2'),
          work_no: w2,
          slots: [
            { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
            { phase: 'build', cli: 'codex', model: 'gpt-5' },
            { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
          ],
        });
        await env.hub.jobs.drainJobs();
        const l2 = env.launcher.launched.at(-1);
        assert.ok(l2 !== undefined);

        const post3 = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
          idempotency_key: nextKey(env, 'c15_p3'),
          project: 'demo',
          requirement: 'c15-3',
          acceptance: ['ok'],
        });
        if (post3.outcome !== 'accepted') throw new Error('p3');
        const w3 = post3.hub.work_no;
        await callMcpTool(env.orch.client, 'propose_roster', {
          idempotency_key: nextKey(env, 'c15_r3'),
          work_no: w3,
          slots: [
            { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
            { phase: 'build', cli: 'codex', model: 'gpt-5' },
            { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
          ],
        });
        await env.hub.jobs.drainJobs();
        const l3 = env.launcher.launched.at(-1);
        assert.ok(l3 !== undefined);
        await pauseCurrentTicket(env.hub, nextKey(env, 'c15_p3_pause'), w3, '既存停止');
        await env.hub.jobs.drainJobs();
        env.hub.db.prepare('UPDATE launches SET ended_at = NULL, end_reason = NULL WHERE id = ?').run(l3.launchId);

        const r1 = reopenHubRaw(env);
        try {
          const tBoot20 = r1.hub.db
            .prepare(
              'SELECT transition_no, operation, from_paused_json, to_paused_json FROM transitions WHERE ticket_id = (SELECT id FROM tickets WHERE work_no = ?) ORDER BY seq DESC LIMIT 1',
            )
            .get(w2) as {
            transition_no: number;
            operation: string;
            from_paused_json: string | null;
            to_paused_json: string | null;
          };
          assert.equal(tBoot20.transition_no, 20);
          assert.equal(tBoot20.operation, 'hub_pause');
          assert.equal(tBoot20.from_paused_json, null);
          assert.deepEqual(JSON.parse(tBoot20.to_paused_json ?? 'null'), {
            paused_from_state: 'opened',
            pause_reasons: ['hub_restart'],
          });

          // w3 は停止中のため遷移は増えず、pause_reason_added が1回
          assert.equal(
            (
              r1.hub.db
                .prepare(
                  "SELECT COUNT(*) AS c FROM operation_log WHERE operation = 'pause_reason_added' AND target = ?",
                )
                .get(w3) as { c: number }
            ).c,
            1,
          );
          const logAdd = r1.hub.db
            .prepare("SELECT detail FROM operation_log WHERE operation = 'pause_reason_added' AND target = ?")
            .get(w3) as { detail: string };
          const dAdd = JSON.parse(logAdd.detail) as {
            from_paused: { paused_from_state: string; pause_reasons: string[] };
            to_paused: { paused_from_state: string; pause_reasons: string[] };
          };
          assert.deepEqual(dAdd.from_paused.pause_reasons, ['supervisor']);
          assert.deepEqual(dAdd.to_paused.pause_reasons, ['supervisor', 'hub_restart']);
        } finally {
          await r1.hub.close();
        }

        // 2回目起動しても理由追加は増えない
        const r2 = reopenHubRaw(env);
        assert.equal(
          (
            r2.hub.db
              .prepare("SELECT COUNT(*) AS c FROM operation_log WHERE operation = 'pause_reason_added' AND target = ?")
              .get(w3) as { c: number }
          ).c,
          1,
        );
        await r2.hub.close();
      } finally {
        await closeTestEnv(env, false);
      }

      // 3) 旧版2 の遷移行の NULL が移行後も保持される
      const v2Path = path.join(tmpDir, 'v2-c15.db');
      const raw2 = new DatabaseSync(v2Path);
      raw2.exec('PRAGMA foreign_keys = OFF;');
      const v2Ddl = LEDGER_DDL.filter(
        (d) => !d.includes('launch_reservations') && !d.includes('launch_end_unconfirmed') && !d.includes('hub_runs'),
      ).map((d) => d.replace(/,\n {2}delivery_id[\s\S]*?STRICT;/, '\n) STRICT;'));
      for (const ddl of v2Ddl) raw2.exec(ddl);
      const t0 = '2026-12-09T00:00:00.000Z';
      raw2.exec(`
        INSERT INTO projects (id, name, repo_path, default_base_branch, operation_mode, supervisor_git_name, supervisor_git_email, created_at)
        VALUES (1, 'demo', '/repo', 'main', 'trial', 'S', 's@example.invalid', '${t0}');
        INSERT INTO tickets (id, project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by, state, route, return_count, paused_from_state, pause_reasons_json, last_transition_seq, created_at, updated_at)
        VALUES (1, 1, 1, 'NRK-0000201', 'r', '[]', 'main', 'noraneko/NRK-0000201', 'orchestrator', 'paused', 'normal', 0, 'designing', '["cli_failure"]', 2, '${t0}', '${t0}');
        INSERT INTO transitions (seq, ticket_id, ticket_seq, transition_no, operation, from_state, to_state, from_route, to_route, from_return_count, to_return_count, actor_kind, actor_ref, at)
        VALUES (2, 1, 1, 20, 'hub_pause', 'designing', 'paused', 'normal', 'normal', 0, 0, 'hub', 'hub', '${t0}');
        PRAGMA user_version = 2;
        PRAGMA foreign_keys = ON;
      `);
      raw2.close();
      const migDb = openLedger(v2Path, () => '2026-12-12T04:00:00.000Z');
      const oldTr = migDb.prepare('SELECT from_paused_json, to_paused_json FROM transitions WHERE seq = 2').get() as {
        from_paused_json: string | null;
        to_paused_json: string | null;
      };
      assert.equal(oldTr.from_paused_json, null);
      assert.equal(oldTr.to_paused_json, null);
      migDb.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('C-16: 一時停止中・取消し後の宛先付き投稿/回答での undeliverable・監督通知・画面詳細・予約0件、冪等再送、納品後処理の見送り通知', async () => {
    const env = await createRestartableEnv();
    try {
      // 1) 一時停止中の宛先付き投稿 (question) と回答 (answer)、および同じ冪等キーによる再送
      const post1 = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
        idempotency_key: nextKey(env, 'c16_p1'),
        project: 'demo',
        requirement: 'c16-1',
        acceptance: ['ok'],
      });
      if (post1.outcome !== 'accepted') throw new Error('p1');
      const wPaused = post1.hub.work_no;
      await callMcpTool(env.orch.client, 'propose_roster', {
        idempotency_key: nextKey(env, 'c16_r1'),
        work_no: wPaused,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await env.hub.jobs.drainJobs();
      const designLaunch = env.launcher.launched.at(-1);
      assert.ok(designLaunch !== undefined);

      // 一時停止前に担当からの質問を 1件作っておく（後で一時停止中に回答するため）
      const connD = await connectInMemoryMcp(env.hub, designLaunch.token, ORCH_TOK);
      await callMcpTool(connD.client, 'claim_contract', { idempotency_key: nextKey(env, 'c16_dc') });
      const qFromDesign = await callMcpTool<{ post_id: number }>(connD.client, 'post_message', {
        idempotency_key: nextKey(env, 'c16_dq'),
        kind: 'question',
        to: ['orchestrator'],
        summary: '設計からの質問',
      });
      assert.equal(qFromDesign.outcome, 'accepted');
      if (qFromDesign.outcome !== 'accepted') throw new Error('dq');
      await connD.close();

      await pauseCurrentTicket(env.hub, nextKey(env, 'c16_pause'), wPaused, '不達試験停止');
      await env.hub.jobs.drainJobs();
      const noticesBeforePaused = (
        env.hub.db
          .prepare(
            "SELECT COUNT(*) AS c FROM posts WHERE ticket_id = (SELECT id FROM tickets WHERE work_no = ?) AND kind = 'notice' AND summary LIKE '%担当へ届けられません%'",
          )
          .get(wPaused) as { c: number }
      ).c;
      const resCountBefore = (
        env.hub.db
          .prepare(
            'SELECT COUNT(*) AS c FROM launch_reservations WHERE ticket_id = (SELECT id FROM tickets WHERE work_no = ?)',
          )
          .get(wPaused) as { c: number }
      ).c;

      const msgKey = nextKey(env, 'c16_msg_paused');
      const m1 = await callMcpTool(env.orch.client, 'post_message', {
        idempotency_key: msgKey,
        work_no: wPaused,
        kind: 'order',
        to: ['design'],
        summary: '停止中指示',
      });
      assert.equal(m1.outcome, 'accepted');
      // 同じ冪等キー再送
      const m1Dup = await callMcpTool(env.orch.client, 'post_message', {
        idempotency_key: msgKey,
        work_no: wPaused,
        kind: 'order',
        to: ['design'],
        summary: '停止中指示',
      });
      assert.deepEqual(m1Dup, m1);

      // 回答投稿も undeliverable + 監督通知
      const ans1 = await callMcpTool(env.orch.client, 'post_message', {
        idempotency_key: nextKey(env, 'c16_ans_paused'),
        work_no: wPaused,
        kind: 'answer',
        reply_to_post_id: qFromDesign.hub.post_id,
        summary: '停止中回答',
      });
      assert.equal(ans1.outcome, 'accepted');

      const wPausedId = (env.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(wPaused) as { id: number })
        .id;
      const undelivPaused = env.hub.db
        .prepare("SELECT status, close_reason FROM wake_requests WHERE ticket_id = ? AND status = 'undeliverable'")
        .all(wPausedId) as Array<{ status: string; close_reason: string }>;
      assert.equal(undelivPaused.length, 2);
      for (const row of undelivPaused) assert.equal(row.close_reason, 'ticket_not_workable');
      assert.equal(
        (
          env.hub.db.prepare('SELECT COUNT(*) AS c FROM launch_reservations WHERE ticket_id = ?').get(wPausedId) as {
            c: number;
          }
        ).c,
        resCountBefore,
      );

      // 画面詳細の supervisor_notices に出力される
      const detailPaused = (await env.hub.stamps.getTicket(wPaused)) as Envelope<TicketDetailOutput>;
      assert.equal(detailPaused.outcome, 'unchanged');
      if (detailPaused.outcome === 'unchanged') {
        const undelivNotices = (detailPaused.hub.supervisor_notices ?? []).filter((n) =>
          (detailPaused.external[n.external_index]?.untrusted_text ?? '').includes('担当へ届けられません'),
        );
        assert.equal(undelivNotices.length, noticesBeforePaused + 2);
      }

      // 2) 取消し後の宛先付き投稿も undeliverable + 監督通知 + 画面詳細出力 + 起動予約0件
      const canPaused = await cancelTicket(env.hub, nextKey(env, 'c16_can'), wPaused, '取消し後試験');
      assert.equal(canPaused.outcome, 'accepted');
      const mCancelled = await callMcpTool(env.orch.client, 'post_message', {
        idempotency_key: nextKey(env, 'c16_msg_can'),
        work_no: wPaused,
        kind: 'question',
        to: ['design'],
        summary: '取消し後質問',
      });
      assert.equal(mCancelled.outcome, 'accepted');
      assert.equal(
        (
          env.hub.db
            .prepare("SELECT COUNT(*) AS c FROM wake_requests WHERE ticket_id = ? AND status = 'undeliverable'")
            .get(wPausedId) as { c: number }
        ).c,
        3,
      );
      assert.equal(
        (
          env.hub.db.prepare('SELECT COUNT(*) AS c FROM launch_reservations WHERE ticket_id = ?').get(wPausedId) as {
            c: number;
          }
        ).c,
        resCountBefore,
      );
      const detailCancelled = (await env.hub.stamps.getTicket(wPaused)) as Envelope<TicketDetailOutput>;
      assert.equal(detailCancelled.outcome, 'unchanged');
      if (detailCancelled.outcome === 'unchanged') {
        const notices = detailCancelled.hub.supervisor_notices ?? [];
        assert.ok(
          notices.some((n) =>
            (detailCancelled.external[n.external_index]?.untrusted_text ?? '').includes('取消し（cancelled）'),
          ),
        );
      }

      // 3) 納品後処理による見送り通知と画面詳細・検収予約0件
      let releaseChecks!: () => void;
      try {
        const { workNo: wSkip, buildLaunch } = await setupToBuildLaunch(env, 'c16_followup_skip');
        const connB = await connectInMemoryMcp(env.hub, buildLaunch.token, ORCH_TOK);
        await callMcpTool(connB.client, 'claim_contract', { idempotency_key: nextKey(env, 'c16_bc') });
        env.launcher.setCloneHead(buildLaunch.clonePath, COMMIT_DESIGN_1_DELIV);
        env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1_DELIV, COMMIT_BUILD_1_DELIV);

        let entered!: () => void;
        const enteredP = new Promise<void>((r) => {
          entered = r;
        });
        const gate = new Promise<void>((r) => {
          releaseChecks = r;
        });
        const origRun = env.launcher.runChecks.bind(env.launcher);
        env.launcher.runChecks = async (req) => {
          entered();
          await gate;
          return origRun(req);
        };
        await callMcpTool(connB.client, 'submit_deliverable', {
          idempotency_key: nextKey(env, 'c16_bd'),
          target_commit: COMMIT_DESIGN_1_DELIV,
          report: { summary: 'BSkip', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        });
        await connB.close();
        buildLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
        await enteredP;

        await pauseCurrentTicket(env.hub, nextKey(env, 'c16_skip_pause'), wSkip, '後処理見送り停止');
        releaseChecks();
        env.launcher.runChecks = origRun;
        await env.hub.jobs.drainJobs();

        const wSkipId = (env.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(wSkip) as { id: number })
          .id;
        assert.equal(
          (
            env.hub.db
              .prepare("SELECT COUNT(*) AS c FROM launch_reservations WHERE ticket_id = ? AND phase = 'accept'")
              .get(wSkipId) as { c: number }
          ).c,
          0,
        );
        const detailSkip = (await env.hub.stamps.getTicket(wSkip)) as Envelope<TicketDetailOutput>;
        assert.equal(detailSkip.outcome, 'unchanged');
        if (detailSkip.outcome === 'unchanged') {
          assert.ok(
            (detailSkip.hub.supervisor_notices ?? []).some((n) =>
              (detailSkip.external[n.external_index]?.untrusted_text ?? '').includes(
                '検収枠の起動を予約しませんでした',
              ),
            ),
          );
        }
      } finally {
        releaseChecks?.();
      }
    } finally {
      await closeTestEnv(env);
    }
  });
});

describe('Issue 50 レビュー2：run-checks の呼出し後に終了を確認できない失敗', () => {
  for (const c of [
    { name: 'internal の応答', code: 'internal', unconfirmed: true },
    { name: '呼出しの例外', code: 'throw', unconfirmed: true },
    { name: '成功応答の項目数の食い違い', code: 'count', unconfirmed: true },
    { name: '成功応答の項目の属性の食い違い', code: 'attr', unconfirmed: true },
    { name: '生成前と確認できる拒否（precondition）', code: 'precondition', unconfirmed: false },
  ] as const) {
    it(`C-13: ${c.name}では、検査行の interrupted_at ${c.unconfirmed ? 'を記録し、確認までは同じ納品の再検査と再開を止める' : 'を記録しない'}`, async () => {
      const env = await createRestartableEnv();
      try {
        const { workNo, buildLaunch } = await setupToBuildLaunch(env, `c13_rc_${c.code}`);
        const connB = await connectInMemoryMcp(env.hub, buildLaunch.token, ORCH_TOK);
        await callMcpTool(connB.client, 'claim_contract', { idempotency_key: nextKey(env, 'bc_rc') });
        env.launcher.setCloneHead(buildLaunch.clonePath, COMMIT_DESIGN_1_DELIV);
        env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1_DELIV, COMMIT_BUILD_1_DELIV);
        const origRunChecks = env.launcher.runChecks.bind(env.launcher);
        env.launcher.runChecks = async (req) => {
          if (c.code === 'throw') throw new Error('接続が切れました');
          if (c.code === 'count' || c.code === 'attr') {
            const good = await origRunChecks(req);
            if (!good.ok) return good;
            const items =
              c.code === 'count'
                ? good.result.items.slice(1)
                : good.result.items.map((it, i) => (i === 0 ? { ...it, required: !it.required } : it));
            return { ok: true, result: { ...good.result, items } };
          }
          return { ok: false, error: { code: c.code, message: '試験用' } };
        };
        await callMcpTool(connB.client, 'submit_deliverable', {
          idempotency_key: nextKey(env, 'bd_rc'),
          target_commit: COMMIT_DESIGN_1_DELIV,
          report: { summary: 'RC', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        });
        await connB.close();
        buildLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
        await env.hub.jobs.drainJobs();

        const run = env.hub.db
          .prepare(
            `SELECT cr.id, cr.interrupted_at, cr.ended_at, cr.all_required_ok FROM check_runs cr
             JOIN tickets t ON t.id = cr.ticket_id WHERE t.work_no = ?`,
          )
          .get(workNo) as {
          id: number;
          interrupted_at: string | null;
          ended_at: string | null;
          all_required_ok: number | null;
        };
        assert.ok(run.ended_at !== null);
        assert.equal(run.all_required_ok, null);
        assert.equal(run.interrupted_at !== null, c.unconfirmed);
        const t = env.hub.db.prepare('SELECT state FROM tickets WHERE work_no = ?').get(workNo) as { state: string };
        assert.equal(t.state, 'paused');
        const stage = env.hub.db
          .prepare("SELECT detail FROM operation_log WHERE operation = 'delivery_followup' AND result = 'rejected'")
          .get() as { detail: string };
        assert.equal(JSON.parse(stage.detail).stage, c.unconfirmed ? 'checks_interrupted' : 'checks');

        if (c.unconfirmed) {
          // 終了確認の前は再開できない（検査番号付きの checks_unfinished）
          const res = await resumeTicket(env.hub, nextKey(env, 'resume_rc'), workNo);
          assert.equal(res.outcome, 'rejected', JSON.stringify(res));
          if (res.outcome === 'rejected') {
            assert.equal(res.rejection.condition, 'checks_unfinished');
          }
        }
      } finally {
        await closeTestEnv(env);
      }
    });
  }
});

describe('Issue 50 C-14：実際の旧版の更新失敗記録（advance_work_branch / ticket:<id> / expected_commit）', () => {
  it('C-14: 旧版が書いた形の記録は、同じチケット・同じ納品コミットだけを拒否の根拠にし、別のチケット・別のコミット・受理済みの記録は根拠にしない', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-c14-legacy-'));
    try {
      const env = await createRestartableEnv({ tmpDir });
      try {
        const t = env.clock.now();
        const insert = env.hub.db.prepare(
          `INSERT INTO operation_log (at, caller_kind, caller_ref, operation, target, result, reject_category, detail)
           VALUES (?, 'hub', 'hub', ?, ?, ?, ?, ?)`,
        );
        // 旧版が書いた形：detail は condition・expected_commit・observed_commit だけ（delivery_id なし）
        insert.run(
          t,
          'advance_work_branch',
          'ticket:7',
          'rejected',
          'transient',
          JSON.stringify({
            condition: 'branch_head_mismatch',
            expected_commit: COMMIT_BUILD_1_DELIV,
            observed_commit: null,
          }),
        );
        // 受理済みの記録・別の操作名は根拠にしない
        insert.run(
          t,
          'advance_work_branch',
          'ticket:8',
          'accepted',
          null,
          JSON.stringify({ expected_commit: COMMIT_BUILD_1_DELIV }),
        );
        insert.run(
          t,
          'branch_advance',
          'ticket:9',
          'rejected',
          'transient',
          JSON.stringify({ expected_commit: COMMIT_BUILD_1_DELIV }),
        );
        const has = (ticketId: number, commit: string) =>
          hasLegacyBranchUpdateFailure(env.hub.db, ticketId, commit as typeof COMMIT_BUILD_1_DELIV);
        assert.equal(has(7, COMMIT_BUILD_1_DELIV), true, '同じチケット・同じ納品コミット');
        assert.equal(has(7, COMMIT_DESIGN_1_DELIV), false, '別の納品コミットは根拠にしない');
        assert.equal(has(70, COMMIT_BUILD_1_DELIV), false, '別のチケットは根拠にしない');
        assert.equal(has(8, COMMIT_BUILD_1_DELIV), false, '受理済みの記録は根拠にしない');
        assert.equal(has(9, COMMIT_BUILD_1_DELIV), false, '旧版の記録の操作名と違う物は根拠にしない');
      } finally {
        await closeTestEnv(env, false);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
