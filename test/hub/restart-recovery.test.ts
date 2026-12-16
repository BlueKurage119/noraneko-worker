import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { WorkNo } from '../../src/contracts/common.ts';
import type { Envelope } from '../../src/contracts/envelope.ts';
import { LEDGER_DDL, USER_VERSION } from '../../src/contracts/ledger-schema.ts';
import type { ResumeStampInput } from '../../src/contracts/ui-api.ts';
import {
  confirmProcessEnded,
  createHub,
  type HubInstance,
  hashToken,
  openLedger,
  verifyApprovalChain,
} from '../../src/hub/index.ts';
import {
  COMMIT_BASE,
  COMMIT_BUILD_1_DELIV,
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
import { ledgerDdlV2 } from './legacy-ledger.ts';

// Issue 50 4.1：C-01〜C-06、C-09、C-11 の受け入れ試験

const ORCH_TOK = 'issue50-orch-token';
const SESS = { session_ref: 'issue50-ui-session' };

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
  opts: {
    tmpDir?: string;
    dbPath?: string;
    clockStart?: string;
    git?: FakeHubGitPort;
    launcher?: FakeLauncherPort;
    startTimers?: boolean;
  } = {},
): Promise<TestHubEnv> {
  const tmpDir = opts.tmpDir ?? mkdtempSync(path.join(os.tmpdir(), 'noraneko-c50-'));
  const dbPath = opts.dbPath ?? path.join(tmpDir, 'ledger.db');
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
    startPeriodicMergeCheck: opts.startTimers ?? false,
  });
  const orch = await connectInMemoryMcp(hub, ORCH_TOK, ORCH_TOK);
  return { tmpDir, dbPath, clock, git, launcher, hub, orch, seq: 0 };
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

function reopenHubRaw(
  env: TestHubEnv,
  opts: { git?: FakeHubGitPort; launcher?: FakeLauncherPort; startTimers?: boolean } = {},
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
    startPeriodicMergeCheck: opts.startTimers ?? false,
  });
  return { hub, git, launcher };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(10);
  }
  throw new Error('待機条件が時間内に満たされませんでした');
}

async function openAndProposeRoster(
  env: TestHubEnv,
  suffix: string,
): Promise<{ workNo: WorkNo; designLaunch: LaunchedWorkerRecord }> {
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
    idempotency_key: nextKey(env, `roster_${suffix}`),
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
  return { workNo, designLaunch };
}

async function completeDesignAndApprove(
  env: TestHubEnv,
  workNo: WorkNo,
  designLaunch: LaunchedWorkerRecord,
): Promise<LaunchedWorkerRecord> {
  const conn = await connectInMemoryMcp(env.hub, designLaunch.token, ORCH_TOK);
  try {
    await callMcpTool(conn.client, 'claim_contract', { idempotency_key: nextKey(env, 'dclaim') });
    env.launcher.setCloneHead(designLaunch.clonePath, COMMIT_DESIGN_1);
    env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
    env.git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# D1');
    const deliv = await callMcpTool(conn.client, 'submit_deliverable', {
      idempotency_key: nextKey(env, 'ddeliv'),
      target_commit: COMMIT_DESIGN_1,
      report: { summary: 'D1', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      design: { doc_path: 'docs/design.md' },
    });
    assert.equal(deliv.outcome, 'accepted');
  } finally {
    await conn.close();
  }
  await env.hub.jobs.drainJobs();
  designLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
  await env.hub.jobs.drainJobs();

  const reqRes = await callMcpTool<{ request_id: number }>(env.orch.client, 'submit_approval_request', {
    idempotency_key: nextKey(env, 'areq'),
    work_no: workNo,
    design_commit: COMMIT_DESIGN_1_DELIV,
    design_doc_path: 'docs/design.md',
    key_points: '要点',
    open_questions: [],
    deferred_points: 'なし',
  });
  assert.equal(reqRes.outcome, 'accepted');
  if (reqRes.outcome !== 'accepted') throw new Error('approval request failed');

  const stamp = await env.hub.stamps.submitDesignApproval(
    {
      decision: 'approve',
      idempotency_key: nextKey(env, 'dapp'),
      work_no: workNo,
      shown_target: {
        design_commit: COMMIT_DESIGN_1_DELIV,
        roster_version: 1,
        approval_request_id: reqRes.hub.request_id,
      },
      answers: [],
      post_build_review: false,
      approval_scope: 'until_merge_declaration',
    },
    SESS,
  );
  assert.equal(stamp.outcome, 'accepted');
  await env.hub.jobs.drainJobs();
  const buildLaunch = env.launcher.launched.at(-1);
  assert.ok(buildLaunch !== undefined);
  return buildLaunch;
}

async function resumeTicket(hub: HubInstance, key: string, workNo: WorkNo): Promise<Envelope<unknown>> {
  const check = await hub.stamps.getStampCheck(workNo);
  assert.equal(check.outcome, 'unchanged');
  if (check.outcome !== 'unchanged') throw new Error('stamp check failed');
  const input: ResumeStampInput = {
    idempotency_key: key,
    work_no: workNo,
    shown_target: {
      state: 'paused',
      last_transition_seq: check.hub.last_transition_seq,
    },
    shown_clones: check.hub.clones,
  };
  return await hub.stamps.submitResume(input, SESS);
}

describe('Issue 50 C-01〜C-02：起動時の照合と再開・凍結撤去', () => {
  it('C-01: 起動の各段階（started前/後・失効後未終了・一時停止中・終端）を close なしで再起動し、2度目は増えず旧グループへ停止を呼ばない', async () => {
    const env1 = await createRestartableEnv();
    try {
      // 1) started 前（pgid=null, ended_at=null）の設計チケット A
      const { workNo: wA, designLaunch: lA } = await openAndProposeRoster(env1, 'c01_a');
      env1.hub.db.prepare('UPDATE launches SET pgid = NULL, pg_started_at = NULL WHERE id = ?').run(lA.launchId);

      // 2) started 後（pgid あり, ended_at=null）の製造チケット B
      const { workNo: wB, designLaunch: lBD } = await openAndProposeRoster(env1, 'c01_b');
      await completeDesignAndApprove(env1, wB, lBD);

      // 3) 納品で失効済みだが ended_at IS NULL のまま落ちたチケット C
      const { workNo: wC, designLaunch: lC } = await openAndProposeRoster(env1, 'c01_c');
      env1.hub.db
        .prepare(
          "UPDATE launches SET revoked_at = '2026-12-12T00:01:00.000Z', revoke_reason = 'delivered' WHERE id = ?",
        )
        .run(lC.launchId);

      // 4) 元から一時停止中（cli_failure）だが未終了の起動があるチケット D
      const { workNo: wD, designLaunch: lD } = await openAndProposeRoster(env1, 'c01_d');
      const pD = await env1.hub.stamps.submitPause(
        {
          idempotency_key: nextKey(env1, 'pause_d'),
          work_no: wD,
          reason: '監督の一時停止',
          shown_target: {
            state: 'opened',
            last_transition_seq: (
              env1.hub.db.prepare('SELECT last_transition_seq FROM tickets WHERE work_no = ?').get(wD) as {
                last_transition_seq: number;
              }
            ).last_transition_seq,
          },
        },
        SESS,
      );
      assert.equal(pD.outcome, 'accepted', JSON.stringify(pD));
      await env1.hub.jobs.drainJobs();
      // 強制的に ended_at=NULL かつ pause_reasons=['cli_failure'] にして起動時理由追加の試験にする
      env1.hub.db.prepare('UPDATE launches SET ended_at = NULL, end_reason = NULL WHERE id = ?').run(lD.launchId);
      env1.hub.db.prepare(`UPDATE tickets SET pause_reasons_json = '["cli_failure"]' WHERE work_no = ?`).run(wD);

      // 5) 終端済み（cancelled）に未終了起動が誤って残ったチケット E
      const { workNo: wE, designLaunch: lE } = await openAndProposeRoster(env1, 'c01_e');
      const eRow = env1.hub.db.prepare('SELECT id, last_transition_seq FROM tickets WHERE work_no = ?').get(wE) as {
        id: number;
        last_transition_seq: number;
      };
      const chkE = await env1.hub.stamps.getStampCheck(wE);
      assert.equal(chkE.outcome, 'unchanged');
      if (chkE.outcome !== 'unchanged') throw new Error('chkE');
      const cancelE = await env1.hub.stamps.submitCancel(
        {
          idempotency_key: nextKey(env1, 'cancel_e'),
          work_no: wE,
          reason: '終了前取消し',
          shown_target: { state: 'opened', last_transition_seq: eRow.last_transition_seq },
          shown_clones: chkE.hub.clones,
        },
        SESS,
      );
      assert.equal(cancelE.outcome, 'accepted', JSON.stringify(cancelE));
      await env1.hub.jobs.drainJobs();
      env1.hub.db.prepare('UPDATE launches SET ended_at = NULL, end_reason = NULL WHERE id = ?').run(lE.launchId);
      // 担当が終了を確かめられていない状態で、クローンが残っているものとして再起動する（指摘16）。
      // 取消しの片付けが再起動の前に走っていても、台帳の行を未破棄へ戻し、再起動の後に消されないことを確かめる
      env1.hub.db
        .prepare(
          `UPDATE clones SET status = 'active', discarded_at = NULL
           WHERE slot_id IN (SELECT rs.id FROM roster_slots rs JOIN rosters r ON r.id = rs.roster_id
                             JOIN tickets t ON t.id = r.ticket_id WHERE t.work_no = ?)`,
        )
        .run(wE);
      const cloneRowsE = env1.hub.db
        .prepare(
          `SELECT c.id, c.path, c.status FROM clones c
           JOIN roster_slots rs ON rs.id = c.slot_id JOIN rosters r ON r.id = rs.roster_id
           JOIN tickets t ON t.id = r.ticket_id WHERE t.work_no = ? ORDER BY c.id`,
        )
        .all(wE) as Array<{ id: number; path: string; status: string }>;
      assert.ok(cloneRowsE.length > 0 && cloneRowsE.every((c) => c.status === 'active'));

      // wB へ待ちの wake 予約（走査で起動させず pending のまま再起動へ残す）
      env1.hub.jobs.setScannerPausedForTest(true);
      await callMcpTool(env1.orch.client, 'post_message', {
        idempotency_key: nextKey(env1, 'c01_wake_b'),
        work_no: wB,
        kind: 'question',
        to: ['design'],
        summary: '待ち質問',
      });

      // 旧 in_progress 冪等と確定済み accepted 冪等を仕込む
      const createdAt = env1.clock.now();
      env1.hub.db
        .prepare(
          `INSERT INTO idempotency (caller_kind, caller_ref, idem_key, operation, content_digest, status, response_json, created_at, finished_at)
           VALUES ('orchestrator', 'orchestrator', 'old_in_prog_key', 'post_contract', 'abc', 'in_progress', NULL, ?, NULL)`,
        )
        .run(createdAt);
      const acceptedCountBefore = (
        env1.hub.db.prepare("SELECT COUNT(*) AS c FROM idempotency WHERE status = 'accepted'").get() as { c: number }
      ).c;

      // close() を呼ばずに別インスタンスで再起動（1回目）
      env1.clock.advanceMs(5000);
      const r1 = reopenHubRaw(env1);
      try {
        // 旧グループへの killProcessGroup が一切呼ばれていない
        assert.equal(r1.launcher.calls.filter((c) => c.op === 'killProcessGroup').length, 0);

        // 非終端 A, B, C は No.20 一時停止（hub_restart）
        for (const w of [wA, wB, wC]) {
          const t = r1.hub.db.prepare('SELECT state, pause_reasons_json FROM tickets WHERE work_no = ?').get(w) as {
            state: string;
            pause_reasons_json: string;
          };
          assert.equal(t.state, 'paused');
          assert.deepEqual(JSON.parse(t.pause_reasons_json), ['hub_restart']);
        }
        // D は理由追加で cli_failure + hub_restart になり、pause_reason_added が 1件
        const tD = r1.hub.db.prepare('SELECT state, pause_reasons_json FROM tickets WHERE work_no = ?').get(wD) as {
          state: string;
          pause_reasons_json: string;
        };
        assert.equal(tD.state, 'paused');
        assert.deepEqual(JSON.parse(tD.pause_reasons_json), ['cli_failure', 'hub_restart']);
        assert.equal(
          (
            r1.hub.db
              .prepare("SELECT COUNT(*) AS c FROM operation_log WHERE operation = 'pause_reason_added' AND target = ?")
              .get(wD) as { c: number }
          ).c,
          1,
        );
        // E は cancelled のまま維持
        const tE = r1.hub.db.prepare('SELECT state FROM tickets WHERE work_no = ?').get(wE) as { state: string };
        assert.equal(tE.state, 'cancelled');

        // 失効時刻・理由の保持（C は delivered が保たれる）
        const rowC = r1.hub.db
          .prepare('SELECT revoked_at, revoke_reason, ended_at FROM launches WHERE id = ?')
          .get(lC.launchId) as { revoked_at: string; revoke_reason: string; ended_at: string };
        assert.equal(rowC.revoked_at, '2026-12-12T00:01:00.000Z');
        assert.equal(rowC.revoke_reason, 'delivered');
        assert.notEqual(rowC.ended_at, null);

        // 終了未確認 5件（A, B, C, D, E）とクローン保持、wB の wake 予約取消し、監督・統括通知
        assert.equal(
          (r1.hub.db.prepare('SELECT COUNT(*) AS c FROM launch_end_unconfirmed').get() as { c: number }).c,
          5,
        );
        // クローンの保持：終了未確認の起動があるチケット（E を含む）のクローンは、終了確認まで破棄しない（Issue 51 の 2.6）。
        // 再起動の後も、どの行も破棄済みにならず、destroy-clone は1回も呼ばれず、E の行の ID・場所・状態が保たれる
        assert.equal(
          (r1.hub.db.prepare('SELECT COUNT(*) AS c FROM clones WHERE discarded_at IS NOT NULL').get() as { c: number })
            .c,
          0,
        );
        assert.equal(r1.launcher.calls.filter((c) => c.op === 'destroyClone').length, 0);
        const afterE = r1.hub.db
          .prepare(
            `SELECT c.id, c.path, c.status FROM clones c
             JOIN roster_slots rs ON rs.id = c.slot_id JOIN rosters r ON r.id = rs.roster_id
             JOIN tickets t ON t.id = r.ticket_id WHERE t.work_no = ? ORDER BY c.id`,
          )
          .all(wE) as Array<{ id: number; path: string; status: string }>;
        assert.deepEqual(afterE, cloneRowsE);
        const wBWake = r1.hub.db
          .prepare(
            'SELECT status, close_reason FROM wake_requests WHERE ticket_id = (SELECT id FROM tickets WHERE work_no = ?)',
          )
          .get(wB) as { status: string; close_reason: string };
        assert.equal(wBWake.status, 'superseded');
        assert.equal(wBWake.close_reason, 'ticket_not_workable');

        // 監督・統括通知が A, B, C, D それぞれに出ている
        for (const w of [wA, wB, wC, wD]) {
          const n = r1.hub.db
            .prepare(
              `SELECT to_json, summary FROM posts
               WHERE ticket_id = (SELECT id FROM tickets WHERE work_no = ?)
                 AND kind = 'notice' AND summary LIKE '%照合対象がある%'`,
            )
            .get(w) as { to_json: string; summary: string } | undefined;
          assert.ok(n !== undefined, `${w}: 通知が必要`);
          assert.deepEqual(JSON.parse(n.to_json), ['orchestrator', 'supervisor']);
          // 本文：作業番号・停止前の状態・対象の枠と起動番号。元から一時停止中でも、停止前の状態に paused を出さない
          assert.ok(n.summary.includes(w), n.summary);
          assert.match(n.summary, /停止前の状態：[^（]+（[a-z_]+）/, n.summary);
          assert.doesNotMatch(n.summary, /停止前の状態：[^（]+（paused）/, `${w}: ${n.summary}`);
          assert.match(n.summary, /枠 #\d+.*起動 #\d+/, n.summary);
        }

        // 旧 in_progress が rejected (not_accepting) になり、確定済み accepted 数は変わらない
        const oldInProg = r1.hub.db
          .prepare("SELECT status, response_json FROM idempotency WHERE idem_key = 'old_in_prog_key'")
          .get() as { status: string; response_json: string };
        assert.equal(oldInProg.status, 'rejected');
        assert.equal(JSON.parse(oldInProg.response_json).rejection.category, 'not_accepting');
        assert.equal(
          (r1.hub.db.prepare("SELECT COUNT(*) AS c FROM idempotency WHERE status = 'accepted'").get() as { c: number })
            .c,
          acceptedCountBefore,
        );

        const transBeforeSecond = (r1.hub.db.prepare('SELECT COUNT(*) AS c FROM transitions').get() as { c: number }).c;
        const noticeBeforeSecond = (
          r1.hub.db.prepare("SELECT COUNT(*) AS c FROM posts WHERE kind = 'notice'").get() as { c: number }
        ).c;

        // 2回目の再起動：遷移・通知・未確認が増えず、旧グループ停止も呼ばれない
        env1.clock.advanceMs(5000);
        const r2 = reopenHubRaw(env1);
        try {
          assert.equal(r2.launcher.calls.filter((c) => c.op === 'killProcessGroup').length, 0);
          assert.equal(
            (r2.hub.db.prepare('SELECT COUNT(*) AS c FROM transitions').get() as { c: number }).c,
            transBeforeSecond,
          );
          assert.equal(
            (r2.hub.db.prepare("SELECT COUNT(*) AS c FROM posts WHERE kind = 'notice'").get() as { c: number }).c,
            noticeBeforeSecond,
          );
          assert.equal(
            (r2.hub.db.prepare('SELECT COUNT(*) AS c FROM launch_end_unconfirmed').get() as { c: number }).c,
            5,
          );
        } finally {
          await r2.hub.close();
        }
      } finally {
        await r1.hub.close();
      }
    } finally {
      await closeTestEnv(env1);
    }
  });

  it('C-02: 閉じた担当だけの設計承認待ち・マージ待ちは再起動後もそのまま進み、起動中 answer 担当がいた判子待ちは停止する', async () => {
    const env1 = await createRestartableEnv();
    try {
      // 1) 閉じた担当だけの設計承認待ち (X)
      const { workNo: wX, designLaunch: lX } = await openAndProposeRoster(env1, 'c02_x');
      const connX = await connectInMemoryMcp(env1.hub, lX.token, ORCH_TOK);
      await callMcpTool(connX.client, 'claim_contract', { idempotency_key: nextKey(env1, 'xc') });
      env1.launcher.setCloneHead(lX.clonePath, COMMIT_DESIGN_1);
      env1.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      env1.git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# X');
      await callMcpTool(connX.client, 'submit_deliverable', {
        idempotency_key: nextKey(env1, 'xd'),
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'X', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      await connX.close();
      await env1.hub.jobs.drainJobs();
      lX.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await env1.hub.jobs.drainJobs();
      const reqX = await callMcpTool<{ request_id: number }>(env1.orch.client, 'submit_approval_request', {
        idempotency_key: nextKey(env1, 'xreq'),
        work_no: wX,
        design_commit: COMMIT_DESIGN_1_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: 'K',
        open_questions: [],
        deferred_points: 'N',
      });
      if (reqX.outcome !== 'accepted') throw new Error('xreq');

      // 2) 閉じた担当だけのマージ待ち (Y)
      const { workNo: wY, designLaunch: lYD } = await openAndProposeRoster(env1, 'c02_y');
      const lYB = await completeDesignAndApprove(env1, wY, lYD);
      const connYB = await connectInMemoryMcp(env1.hub, lYB.token, ORCH_TOK);
      await callMcpTool(connYB.client, 'claim_contract', { idempotency_key: nextKey(env1, 'ybc') });
      env1.launcher.setCloneHead(lYB.clonePath, COMMIT_DESIGN_1_DELIV);
      env1.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1_DELIV, COMMIT_BUILD_1_DELIV);
      await callMcpTool(connYB.client, 'submit_deliverable', {
        idempotency_key: nextKey(env1, 'ybd'),
        target_commit: COMMIT_DESIGN_1_DELIV,
        report: { summary: 'YB', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      });
      await connYB.close();
      await env1.hub.jobs.drainJobs();
      lYB.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await env1.hub.jobs.drainJobs();
      const lYA = env1.launcher.launched.at(-1);
      assert.ok(lYA !== undefined);
      const connYA = await connectInMemoryMcp(env1.hub, lYA.token, ORCH_TOK);
      await callMcpTool(connYA.client, 'claim_contract', { idempotency_key: nextKey(env1, 'yac') });
      const vY = await callMcpTool(connYA.client, 'submit_verdict', {
        idempotency_key: nextKey(env1, 'yav'),
        verdict: 'pass',
        target_commit: COMMIT_BUILD_1_DELIV,
        summary: 'YB 合格',
      });
      assert.equal(vY.outcome, 'accepted', JSON.stringify(vY));
      await connYA.close();
      await env1.hub.jobs.drainJobs();
      lYA.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await env1.hub.jobs.drainJobs();
      const declY = await callMcpTool(env1.orch.client, 'declare_mergeable', {
        idempotency_key: nextKey(env1, 'ydecl'),
        work_no: wY,
        target_commit: COMMIT_BUILD_1_DELIV,
      });
      assert.equal(declY.outcome, 'accepted', JSON.stringify(declY));

      // 3) 起動中の answer 担当がいる設計承認待ち (Z)
      const { workNo: wZ, designLaunch: lZ } = await openAndProposeRoster(env1, 'c02_z');
      const connZ = await connectInMemoryMcp(env1.hub, lZ.token, ORCH_TOK);
      await callMcpTool(connZ.client, 'claim_contract', { idempotency_key: nextKey(env1, 'zc') });
      env1.launcher.setCloneHead(lZ.clonePath, COMMIT_DESIGN_1);
      env1.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      env1.git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# Z');
      await callMcpTool(connZ.client, 'submit_deliverable', {
        idempotency_key: nextKey(env1, 'zd'),
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'Z', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      await connZ.close();
      await env1.hub.jobs.drainJobs();
      lZ.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await env1.hub.jobs.drainJobs();
      await callMcpTool(env1.orch.client, 'submit_approval_request', {
        idempotency_key: nextKey(env1, 'zreq'),
        work_no: wZ,
        design_commit: COMMIT_DESIGN_1_DELIV,
        design_doc_path: 'docs/design.md',
        key_points: 'KZ',
        open_questions: [],
        deferred_points: 'NZ',
      });
      // answer 起動を起こし、終了させないまま残す
      await callMcpTool(env1.orch.client, 'post_message', {
        idempotency_key: nextKey(env1, 'zq'),
        work_no: wZ,
        kind: 'question',
        to: ['design'],
        summary: 'Z への確認質問',
      });
      await env1.hub.jobs.drainJobs();
      const ansZ = env1.launcher.launched.at(-1);
      assert.ok(ansZ !== undefined);

      // close() なしで再起動
      env1.clock.advanceMs(5000);
      const r2 = reopenHubRaw(env1);
      try {
        assert.equal(
          (r2.hub.db.prepare('SELECT state FROM tickets WHERE work_no = ?').get(wX) as { state: string }).state,
          'awaiting_design_approval',
        );
        assert.equal(
          (r2.hub.db.prepare('SELECT state FROM tickets WHERE work_no = ?').get(wY) as { state: string }).state,
          'awaiting_merge',
        );
        const tZ = r2.hub.db
          .prepare('SELECT state, paused_from_state, pause_reasons_json FROM tickets WHERE work_no = ?')
          .get(wZ) as { state: string; paused_from_state: string; pause_reasons_json: string };
        assert.equal(tZ.state, 'paused');
        assert.equal(tZ.paused_from_state, 'awaiting_design_approval');
        assert.deepEqual(JSON.parse(tZ.pause_reasons_json), ['hub_restart']);
        assert.equal(
          (
            r2.hub.db
              .prepare('SELECT launch_id, reason FROM launch_end_unconfirmed WHERE launch_id = ?')
              .get(ansZ.launchId) as { launch_id: number; reason: string }
          ).reason,
          'hub_restart',
        );

        // X の設計承認が通常経路で進む
        const appX = await r2.hub.stamps.submitDesignApproval(
          {
            decision: 'approve',
            idempotency_key: nextKey(env1, 'xapp_after'),
            work_no: wX,
            shown_target: {
              design_commit: COMMIT_DESIGN_1_DELIV,
              roster_version: 1,
              approval_request_id: reqX.hub.request_id,
            },
            answers: [],
            post_build_review: false,
            approval_scope: 'until_merge_declaration',
          },
          SESS,
        );
        assert.equal(appX.outcome, 'accepted');

        // Y のマージ照合が通常経路で完了する
        r2.git.mergeEvidenceValue = {
          base_head: COMMIT_MERGE_1,
          merged: true,
          how: 'merge_commit',
          merge_commit: COMMIT_MERGE_1,
          work_side_head: COMMIT_BUILD_1_DELIV,
          committer: { name: 'Supervisor', email: 'supervisor@example.invalid' },
          by_supervisor: true,
          commits_after_accept: [],
        };
        await r2.hub.jobs.runMergeCheckOnce();
        assert.equal(
          (r2.hub.db.prepare('SELECT state FROM tickets WHERE work_no = ?').get(wY) as { state: string }).state,
          'done',
        );
      } finally {
        for (const l of r2.launcher.launched) {
          l.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
        }
        await r2.hub.close();
      }
    } finally {
      await closeTestEnv(env1);
    }
  });
});

describe('Issue 50 C-03〜C-06：台帳起点の予約・競合・排他', () => {
  it('C-03: 予約実行の各境界での中断・引き継ぎ・再試行（占有時は失敗経路）・消費済み非再送・launch_prepare 詳細参照', async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'noraneko-c03-'));
    try {
      // 1) 遷移確定直後（起動行なし）の中断 → 次回走査で同じ場所が空なら1回起動
      {
        const dir1 = path.join(tmpRoot, 'case1');
        mkdirSync(dir1, { recursive: true });
        const env = await createRestartableEnv({ tmpDir: dir1 });
        try {
          const post = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
            idempotency_key: 'c03_p1_0001',
            project: 'demo',
            requirement: 'c03-1',
            acceptance: ['a'],
          });
          if (post.outcome !== 'accepted') throw new Error('p1');
          env.hub.jobs.setScannerPausedForTest(true);
          await callMcpTool(env.orch.client, 'propose_roster', {
            idempotency_key: 'c03_r1_0001',
            work_no: post.hub.work_no,
            slots: [
              { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
              { phase: 'build', cli: 'codex', model: 'gpt-5' },
              { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
            ],
          });
          assert.equal(env.launcher.launched.length, 0);

          const r = reopenHubRaw(env);
          try {
            await r.hub.jobs.drainJobs();
            assert.equal(r.launcher.launched.length, 1);
            const res = r.hub.db.prepare('SELECT status, launch_id FROM launch_reservations').get() as {
              status: string;
              launch_id: number | null;
            };
            assert.equal(res.status, 'launched');
            assert.equal(res.launch_id, r.launcher.launched[0]?.launchId);
          } finally {
            for (const l of r.launcher.launched) l.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
            await r.hub.close();
          }
        } finally {
          await closeTestEnv(env, false);
        }
      }

      // 2) クローン準備中に中断（占有が残っていれば次の運転で #28 の create_clone 失敗経路へ進み一時停止）
      {
        const dir2 = path.join(tmpRoot, 'case2');
        mkdirSync(dir2, { recursive: true });
        const env = await createRestartableEnv({ tmpDir: dir2 });
        try {
          const post = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
            idempotency_key: 'c03_p2_0001',
            project: 'demo',
            requirement: 'c03-2',
            acceptance: ['a'],
          });
          if (post.outcome !== 'accepted') throw new Error('p2');
          const workNo = post.hub.work_no;

          env.hub.jobs.setScannerPausedForTest(true);
          await callMcpTool(env.orch.client, 'propose_roster', {
            idempotency_key: 'c03_r2_0001',
            work_no: workNo,
            slots: [
              { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
              { phase: 'build', cli: 'codex', model: 'gpt-5' },
              { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
            ],
          });
          // クローン準備中を模擬し、起動行はまだ作られないまま別ハブで引き継ぐ（占有失敗経路）
          const nextLauncher = new FakeLauncherPort(env.git);
          const origCreateClone = nextLauncher.createClone.bind(nextLauncher);
          let failCloneOnce = true;
          nextLauncher.createClone = async (req) => {
            if (failCloneOnce) {
              failCloneOnce = false;
              return { ok: false, error: { code: 'precondition', message: '作成先が既にあります（試験用）' } };
            }
            return origCreateClone(req);
          };
          const r = reopenHubRaw(env, { git: env.git, launcher: nextLauncher });
          try {
            await r.hub.jobs.drainJobs();
            assert.equal(nextLauncher.launched.length, 0);
            const t = r.hub.db
              .prepare('SELECT state, pause_reasons_json FROM tickets WHERE work_no = ?')
              .get(workNo) as { state: string; pause_reasons_json: string };
            assert.equal(t.state, 'paused');
            assert.deepEqual(JSON.parse(t.pause_reasons_json), ['cli_failure']);
          } finally {
            await r.hub.close();
          }
        } finally {
          await closeTestEnv(env, false);
        }
      }

      // 3) 起動行の確定直後・launchCli 呼出し前／呼出し後の中断 → 再送せず一時停止し、launch_prepare は承認依頼で参照できる
      {
        const dir3 = path.join(tmpRoot, 'case3');
        mkdirSync(dir3, { recursive: true });
        const env = await createRestartableEnv({ tmpDir: dir3 });
        try {
          const { workNo, designLaunch } = await openAndProposeRoster(env, 'c03_3');
          // 設計納品後、承認依頼は launch_prepare.detail.ticket_id / transition_seq を参照して受理できる
          const prep = env.hub.db
            .prepare("SELECT detail FROM operation_log WHERE operation = 'launch_prepare' AND target = ?")
            .get(`launch:${designLaunch.launchId}`) as { detail: string };
          const dParsed = JSON.parse(prep.detail) as { ticket_id: number; transition_seq: number };
          assert.equal(typeof dParsed.ticket_id, 'number');
          assert.equal(typeof dParsed.transition_seq, 'number');

          const lB = await completeDesignAndApprove(env, workNo, designLaunch);
          void lB;
          // ここで起動行 INSERT 確定済み & 消費済み (launched) のままプロセス再起動
          const r = reopenHubRaw(env);
          try {
            await r.hub.jobs.drainJobs();
            // 消費済み予約が再実行されず、一時停止＆起動追加 0
            assert.equal(r.launcher.launched.length, 0);
            const t = r.hub.db.prepare('SELECT state FROM tickets WHERE work_no = ?').get(workNo) as { state: string };
            assert.equal(t.state, 'paused');
          } finally {
            await r.hub.close();
          }
        } finally {
          await closeTestEnv(env, false);
        }
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('C-04: pending の複数まとめ・起動中/未確認の待機・無効枠と状態の閉鎖・別枠先行・再起動引き継ぎ', async () => {
    const env = await createRestartableEnv();
    try {
      const { workNo, designLaunch } = await openAndProposeRoster(env, 'c04_1');
      // 設計を納品・閉じて設計承認待ちにした後、別チケットも作る
      const conn = await connectInMemoryMcp(env.hub, designLaunch.token, ORCH_TOK);
      await callMcpTool(conn.client, 'claim_contract', { idempotency_key: nextKey(env, 'd1c') });
      env.launcher.setCloneHead(designLaunch.clonePath, COMMIT_DESIGN_1);
      env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      env.git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# C04');
      await callMcpTool(conn.client, 'submit_deliverable', {
        idempotency_key: nextKey(env, 'd1d'),
        target_commit: COMMIT_DESIGN_1,
        report: { summary: 'D', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      await conn.close();
      await env.hub.jobs.drainJobs();
      designLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await env.hub.jobs.drainJobs();

      // 1) 同じ枠に複数投稿 → 1回の起動（同じ launch_id）でまとめて launched になる
      env.hub.jobs.setScannerPausedForTest(true);
      await callMcpTool(env.orch.client, 'post_message', {
        idempotency_key: nextKey(env, 'm1'),
        work_no: workNo,
        kind: 'question',
        to: ['design'],
        summary: '質問1',
      });
      await callMcpTool(env.orch.client, 'post_message', {
        idempotency_key: nextKey(env, 'm2'),
        work_no: workNo,
        kind: 'question',
        to: ['design'],
        summary: '質問2',
      });
      const wakesPending = env.hub.db
        .prepare("SELECT id, status FROM wake_requests WHERE status = 'pending'")
        .all() as Array<{ id: number; status: string }>;
      assert.equal(wakesPending.length, 2);

      // 走査 paused のまま close せず再起動し、有効な投稿分が再起動後の走査で 1度だけ launched になること
      const r2 = reopenHubRaw(env);
      try {
        await r2.hub.jobs.drainJobs();
        assert.equal(r2.launcher.launched.length, 1);
        const w0 = wakesPending[0];
        const w1 = wakesPending[1];
        assert.ok(w0 !== undefined && w1 !== undefined);
        const launchedWakes = r2.hub.db
          .prepare('SELECT id, status, launch_id FROM wake_requests WHERE id IN (?, ?)')
          .all(w0.id, w1.id) as Array<{ id: number; status: string; launch_id: number }>;
        assert.equal(launchedWakes[0]?.status, 'launched');
        assert.equal(launchedWakes[1]?.status, 'launched');
        assert.equal(launchedWakes[0]?.launch_id, launchedWakes[1]?.launch_id);

        // 2) 上記の設計枠が起動中（未終了）の間に、同じ設計枠への新しい pending と、別チケットの空き枠の予約を入れる
        await callMcpTool((await connectInMemoryMcp(r2.hub, ORCH_TOK, ORCH_TOK)).client, 'post_message', {
          idempotency_key: nextKey(env, 'm3'),
          work_no: workNo,
          kind: 'question',
          to: ['design'],
          summary: '起動中の質問3',
        });
        const orch2 = await connectInMemoryMcp(r2.hub, ORCH_TOK, ORCH_TOK);
        const postB = await callMcpTool<{ work_no: WorkNo }>(orch2.client, 'post_contract', {
          idempotency_key: nextKey(env, 'pb'),
          project: 'demo',
          requirement: '別チケット B',
          acceptance: ['ok'],
        });
        if (postB.outcome !== 'accepted') throw new Error('postB');
        await callMcpTool(orch2.client, 'propose_roster', {
          idempotency_key: nextKey(env, 'rb'),
          work_no: postB.hub.work_no,
          slots: [
            { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
            { phase: 'build', cli: 'codex', model: 'gpt-5' },
            { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
          ],
        });
        await orch2.close();
        await r2.hub.jobs.drainJobs();
        // 起動中の枠（w1 design）の m3 は pending で残り、別チケット B は先に起動している
        const m3Row = r2.hub.db.prepare("SELECT status FROM wake_requests WHERE status = 'pending'").all() as Array<{
          status: string;
        }>;
        assert.equal(m3Row.length, 1);
        assert.equal(r2.launcher.launched.length, 2);

        // 3) 無効な状態（cancelled）になった枠の pending は理由付き superseded になる
        const tRow = r2.hub.db
          .prepare('SELECT id, state, last_transition_seq FROM tickets WHERE work_no = ?')
          .get(workNo) as {
          id: number;
          state: string;
          last_transition_seq: number;
        };
        for (const l of r2.launcher.launched) l.resolveExit?.({ type: 'exit', code: 0, signal: null });
        await r2.hub.jobs.drainJobs();
        const tNow = r2.hub.db
          .prepare('SELECT state, last_transition_seq FROM tickets WHERE work_no = ?')
          .get(workNo) as { state: string; last_transition_seq: number };
        const fakeOldSlotId = Number(
          r2.hub.db
            .prepare(
              `INSERT INTO wake_requests (ticket_id, slot_id, cause, post_id, status, created_at)
                 VALUES (?, (SELECT MAX(id) FROM roster_slots WHERE phase='design'), 'mention', (SELECT MAX(id) FROM posts WHERE ticket_id=?), 'pending', ?)`,
            )
            .run(tRow.id, tRow.id, env.clock.now()).lastInsertRowid,
        );
        const chk = await r2.hub.stamps.getStampCheck(workNo);
        if (chk.outcome !== 'unchanged') throw new Error('chk');
        await r2.hub.stamps.submitCancel(
          {
            idempotency_key: nextKey(env, 'can_c04'),
            work_no: workNo,
            reason: '終端取消',
            shown_target: { state: tNow.state as 'designing', last_transition_seq: tNow.last_transition_seq },
            shown_clones: chk.hub.clones,
          },
          SESS,
        );
        const cancelledWake = r2.hub.db
          .prepare('SELECT status, close_reason FROM wake_requests WHERE id = ?')
          .get(fakeOldSlotId) as { status: string; close_reason: string };
        assert.equal(cancelledWake.status, 'superseded');
        assert.equal(cancelledWake.close_reason, 'ticket_not_workable');
      } finally {
        for (const l of r2.launcher.launched) l.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
        await r2.hub.close();
      }
    } finally {
      await closeTestEnv(env);
    }
  });

  it('C-05: 一時停止・取消しと、準備中の予約・投稿・後処理完了の競合と、再起動・再開時の非復活', async () => {
    const env = await createRestartableEnv();
    try {
      const { workNo, designLaunch } = await openAndProposeRoster(env, 'c05_1');
      const lB = await completeDesignAndApprove(env, workNo, designLaunch);
      // lB を納品済みにしておくと、後に paused から再開しても build は納品済みのため起こされない
      const connB = await connectInMemoryMcp(env.hub, lB.token, ORCH_TOK);
      await callMcpTool(connB.client, 'claim_contract', { idempotency_key: nextKey(env, 'c05bc') });
      env.launcher.setCloneHead(lB.clonePath, COMMIT_DESIGN_1_DELIV);
      env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1_DELIV, COMMIT_BUILD_1_DELIV);

      // 後処理の advanceWorkBranchGate を止めた状態で納品し、完了と pause を競合させる
      let releaseAdv: () => void = () => undefined;
      env.git.advanceWorkBranchGate = new Promise<void>((r) => {
        releaseAdv = r;
      });
      await callMcpTool(connB.client, 'submit_deliverable', {
        idempotency_key: nextKey(env, 'c05bd'),
        target_commit: COMMIT_DESIGN_1_DELIV,
        report: { summary: 'B', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      });
      await connB.close();
      await waitUntil(() => env.git.calls.some((c) => c.op === 'advanceWorkBranch'));

      const tPrePause = env.hub.db
        .prepare('SELECT state, last_transition_seq FROM tickets WHERE work_no = ?')
        .get(workNo) as { state: string; last_transition_seq: number };
      const chk = await env.hub.stamps.getStampCheck(workNo);
      if (chk.outcome !== 'unchanged') throw new Error('chk');
      const pRes = await env.hub.stamps.submitPause(
        {
          idempotency_key: nextKey(env, 'c05pause'),
          work_no: workNo,
          reason: '後処理中に一時停止',
          shown_target: { state: tPrePause.state as 'accepting', last_transition_seq: tPrePause.last_transition_seq },
        },
        SESS,
      );
      assert.equal(pRes.outcome, 'accepted');

      // 一時停止中の投稿は見送られる（予約されない・undeliverable）
      await callMcpTool(env.orch.client, 'post_message', {
        idempotency_key: nextKey(env, 'c05msg'),
        work_no: workNo,
        kind: 'question',
        to: ['accept'],
        summary: '一時停止中の質問',
      });
      assert.equal(
        (
          env.hub.db
            .prepare("SELECT COUNT(*) AS c FROM wake_requests WHERE status IN ('pending','reserved')")
            .get() as { c: number }
        ).c,
        0,
      );

      releaseAdv();
      env.git.advanceWorkBranchGate = null;
      await env.hub.jobs.drainJobs();
      lB.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await env.hub.jobs.drainJobs();

      // 再起動しても閉じた予約は復活せず、再開は検査後処理から（あるいは検収だけ）進み、既に納品済みの build と元の wake は起こさない
      const launchesBeforeResume = env.launcher.launched.length;
      const rRes = await resumeTicket(env.hub, nextKey(env, 'c05res'), workNo);
      assert.equal(rRes.outcome, 'accepted');
      await env.hub.jobs.drainJobs();
      const afterLaunches = env.launcher.launched.slice(launchesBeforeResume);
      assert.equal(afterLaunches.length, 1);
      assert.equal(afterLaunches[0]?.cli, 'agy');
      assert.equal(
        (env.hub.db.prepare("SELECT COUNT(*) AS c FROM wake_requests WHERE status = 'launched'").get() as { c: number })
          .c,
        0,
      );
    } finally {
      await closeTestEnv(env);
    }
  });

  it('C-05: 取消しと投稿の両順序：先の投稿の待ちは取消しで閉じ、先の取消しの後の投稿は予約されない。再起動後も、閉じた旧行は ID のまま閉じていて起動しない', async () => {
    const cancelWith = async (env: TestHubEnv, workNo: WorkNo, key: string) => {
      const chk = await env.hub.stamps.getStampCheck(workNo);
      if (chk.outcome !== 'unchanged') throw new Error('chk');
      const row = env.hub.db
        .prepare('SELECT state, last_transition_seq FROM tickets WHERE work_no = ?')
        .get(workNo) as {
        state: string;
        last_transition_seq: number;
      };
      return await env.hub.stamps.submitCancel(
        {
          idempotency_key: key,
          work_no: workNo,
          reason: '競合の試験',
          shown_target: { state: row.state as 'opened', last_transition_seq: row.last_transition_seq },
          shown_clones: chk.hub.clones,
        },
        SESS,
      );
    };
    const wakeRows = (env: TestHubEnv) =>
      env.hub.db.prepare('SELECT id, status, close_reason, launch_id FROM wake_requests ORDER BY id').all();
    const resRows = (env: TestHubEnv) =>
      env.hub.db.prepare('SELECT id, status, close_reason, launch_id FROM launch_reservations ORDER BY id').all();

    // 順序A：投稿（待ちの wake）が先、取消しが後
    {
      const env = await createRestartableEnv();
      try {
        const { workNo, designLaunch } = await openAndProposeRoster(env, 'c05_ord_a');
        await completeDesignAndApprove(env, workNo, designLaunch);
        env.hub.jobs.setScannerPausedForTest(true);
        await callMcpTool(env.orch.client, 'post_message', {
          idempotency_key: nextKey(env, 'c05_a_msg'),
          work_no: workNo,
          kind: 'question',
          to: ['design'],
          summary: '取消しより先の質問',
        });
        const pending = env.hub.db
          .prepare("SELECT COUNT(*) AS c FROM wake_requests WHERE status = 'pending'")
          .get() as {
          c: number;
        };
        assert.equal(pending.c, 1, '取消しの前は待ちが1件ある');
        const can = await cancelWith(env, workNo, nextKey(env, 'c05_a_cancel'));
        assert.equal(can.outcome, 'accepted', JSON.stringify(can));
        const w = wakeRows(env) as Array<{ status: string; close_reason: string }>;
        assert.equal(w.length, 1);
        assert.equal(w[0]?.status, 'superseded');
        const launchesBefore = env.launcher.launched.length;
        const wBefore = JSON.stringify(wakeRows(env));
        const rBefore = JSON.stringify(resRows(env));

        const r = reopenHubRaw(env);
        try {
          await r.hub.jobs.drainJobs();
          assert.equal(r.launcher.launched.length, 0, '閉じた待ちは復活しない');
          assert.equal(JSON.stringify(wakeRows({ ...env, hub: r.hub })), wBefore, '閉じた旧行は ID のまま変わらない');
          assert.equal(JSON.stringify(resRows({ ...env, hub: r.hub })), rBefore);
        } finally {
          await r.hub.close();
        }
        assert.equal(env.launcher.launched.length, launchesBefore);
      } finally {
        await closeTestEnv(env);
      }
    }

    // 順序B：取消しが先、投稿が後
    {
      const env = await createRestartableEnv();
      try {
        const { workNo, designLaunch } = await openAndProposeRoster(env, 'c05_ord_b');
        await completeDesignAndApprove(env, workNo, designLaunch);
        env.hub.jobs.setScannerPausedForTest(true);
        const can = await cancelWith(env, workNo, nextKey(env, 'c05_b_cancel'));
        assert.equal(can.outcome, 'accepted', JSON.stringify(can));
        const post = await callMcpTool(env.orch.client, 'post_message', {
          idempotency_key: nextKey(env, 'c05_b_msg'),
          work_no: workNo,
          kind: 'question',
          to: ['design'],
          summary: '取消しより後の質問',
        });
        assert.equal(post.outcome, 'accepted', JSON.stringify(post));
        assert.equal(
          (
            env.hub.db
              .prepare("SELECT COUNT(*) AS c FROM wake_requests WHERE status IN ('pending','reserved','launched')")
              .get() as { c: number }
          ).c,
          0,
          '取消し後の投稿は予約されない',
        );
        const wBefore = JSON.stringify(wakeRows(env));
        const r = reopenHubRaw(env);
        try {
          await r.hub.jobs.drainJobs();
          assert.equal(r.launcher.launched.length, 0);
          assert.equal(JSON.stringify(wakeRows({ ...env, hub: r.hub })), wBefore);
        } finally {
          await r.hub.close();
        }
      } finally {
        await closeTestEnv(env);
      }
    }
  });

  it('C-06: 再送・重複走査の排他、前提違いの閉鎖、answer による世代前進の許容、launch_failed 非戻し', async () => {
    const env = await createRestartableEnv();
    try {
      // 1) 同じ確定の再送 & 複数回 notifyLaunchScanner() でも 1件だけ起動
      const post = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
        idempotency_key: 'c06_post_1',
        project: 'demo',
        requirement: 'c06',
        acceptance: ['ok'],
      });
      if (post.outcome !== 'accepted') throw new Error('p');
      const workNo = post.hub.work_no;

      const r1 = await callMcpTool(env.orch.client, 'propose_roster', {
        idempotency_key: 'c06_ros_1',
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      assert.equal(r1.outcome, 'accepted');
      const rDup = await callMcpTool(env.orch.client, 'propose_roster', {
        idempotency_key: 'c06_ros_1',
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      assert.equal(rDup.outcome, 'accepted');
      env.hub.jobs.notifyLaunchScanner();
      env.hub.jobs.notifyLaunchScanner();
      await env.hub.jobs.drainJobs();
      assert.equal(env.launcher.launched.length, 1);
      assert.equal((env.hub.db.prepare('SELECT COUNT(*) AS c FROM launch_reservations').get() as { c: number }).c, 1);

      // 2) 前提違い（transition_changed）は理由付きで閉じる（稼働中チケットで claim_contract 後の過去 seq を使う）
      const tRow = env.hub.db.prepare('SELECT id, last_transition_seq FROM tickets WHERE work_no = ?').get(workNo) as {
        id: number;
        last_transition_seq: number;
      };
      const slotBuild = (
        env.hub.db.prepare("SELECT id FROM roster_slots WHERE phase = 'build'").get() as { id: number }
      ).id;
      const firstLaunch = env.launcher.launched[0];
      assert.ok(firstLaunch !== undefined);
      const connC06 = await connectInMemoryMcp(env.hub, firstLaunch.token, ORCH_TOK);
      await callMcpTool(connC06.client, 'claim_contract', { idempotency_key: 'c06_claim_1' });
      await connC06.close();
      const postSeq = tRow.last_transition_seq;
      // 稼働状態 (designing, seq=2) で slotBuild に旧 trigger_seq (seq=1) の予約を入れる → transition_changed で cancelled
      env.hub.db
        .prepare(
          `INSERT INTO launch_reservations (ticket_id, slot_id, phase, roster_version, expected_max_gen, trigger_seq, created_at, status)
           VALUES (?, ?, 'build', 1, 0, ?, ?, 'waiting')`,
        )
        .run(tRow.id, slotBuild, postSeq, env.clock.now());
      env.hub.jobs.notifyLaunchScanner();
      await env.hub.jobs.drainJobs();
      const mismatchRes = env.hub.db
        .prepare('SELECT status, close_reason FROM launch_reservations ORDER BY id DESC LIMIT 1')
        .get() as { status: string; close_reason: string };
      assert.equal(mismatchRes.status, 'cancelled');
      assert.equal(mismatchRes.close_reason, 'transition_changed');

      // 3) answer だけによる世代前進（expected_max_gen=1 なのに、answer が gen=2 として完了済み）なら遷移予約が閉じることなく起動される
      firstLaunch.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await env.hub.jobs.drainJobs();
      env.hub.jobs.setScannerPausedForTest(true);
      await resumeTicket(env.hub, nextKey(env, 'c06_res1'), workNo);
      const slotDesign = (
        env.hub.db.prepare("SELECT id FROM roster_slots WHERE phase = 'design'").get() as { id: number }
      ).id;
      const aRow = env.hub.db
        .prepare(
          'SELECT assignee_id, os_user, cli, args_json, home, path_env, clone_id, deadline_at FROM launches WHERE id = ?',
        )
        .get(firstLaunch.launchId) as {
        assignee_id: number;
        os_user: string;
        cli: string;
        args_json: string;
        home: string;
        path_env: string;
        clone_id: number;
        deadline_at: string;
      };
      // resume が作った expected_max_gen=1 の waiting 予約が走る前に、同スロットで gen=2 の answer 起動が完了済みの状態を作る
      const tsAns = env.clock.now();
      env.hub.db
        .prepare(
          `INSERT INTO launches (assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json, home, path_env, clone_id, deadline_at, started_at, ended_at, end_reason, revoked_at, revoke_reason, purpose)
           VALUES (?, ?, ?, 2, 'c06_ans_gen2_hash', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'exited', ?, 'exited', 'answer')`,
        )
        .run(
          aRow.assignee_id,
          tRow.id,
          slotDesign,
          aRow.os_user,
          aRow.cli,
          aRow.args_json,
          aRow.home,
          aRow.path_env,
          aRow.clone_id,
          aRow.deadline_at,
          tsAns,
          tsAns,
          tsAns,
        );
      env.hub.jobs.setScannerPausedForTest(false);
      await env.hub.jobs.drainJobs();
      const l3 = env.launcher.launched.at(-1);
      assert.ok(l3 !== undefined && l3.launchId > firstLaunch.launchId);
      const l3Row = env.hub.db.prepare('SELECT generation FROM launches WHERE id = ?').get(l3.launchId) as {
        generation: number;
      };
      assert.equal(l3Row.generation, 3);

      // 4) launchCli 失敗で終了した launched 予約は waiting に戻らない
      const post2 = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
        idempotency_key: 'c06_post_2',
        project: 'demo',
        requirement: 'c06 fail',
        acceptance: ['ok'],
      });
      if (post2.outcome !== 'accepted') throw new Error('p2');
      env.launcher.launchCli = async () => ({
        ok: false,
        error: { code: 'precondition', message: 'fail' },
        stop_outcome: { status: 'not_started' },
      });
      await callMcpTool(env.orch.client, 'propose_roster', {
        idempotency_key: 'c06_ros_2',
        work_no: post2.hub.work_no,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await env.hub.jobs.drainJobs();
      const t2Row = env.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(post2.hub.work_no) as {
        id: number;
      };
      const rFail = env.hub.db
        .prepare('SELECT status, launch_id FROM launch_reservations WHERE ticket_id = ?')
        .get(t2Row.id) as { status: string; launch_id: number };
      assert.equal(rFail.status, 'launched');
      assert.ok(rFail.launch_id > 0);
    } finally {
      await closeTestEnv(env);
    }
  });
});

describe('Issue 50 C-03：確定の境界（準備完了後・起動行確定前、起動行確定後・呼出し前）', () => {
  const slots = [
    { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
    { phase: 'build', cli: 'codex', model: 'gpt-5' },
    { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
  ];

  // 準備（クローン作成・AGENTS.md 検証・launch_prepare の記録）が済み、brief.json の書込みで止まったまま中断した状態を作る
  async function stopAfterPrepare(
    env: TestHubEnv,
    suffix: string,
  ): Promise<{ workNo: WorkNo; preparedId: number; release: () => void }> {
    let entered = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    env.launcher.writeFile = async () => {
      entered = true;
      await gate;
      return { ok: false as const, error: { code: 'internal' as const, message: '試験の後始末' } };
    };
    const post = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
      idempotency_key: nextKey(env, `post_${suffix}`),
      project: 'demo',
      requirement: `要件 ${suffix}`,
      acceptance: ['条件'],
    });
    if (post.outcome !== 'accepted') throw new Error('post');
    await callMcpTool(env.orch.client, 'propose_roster', {
      idempotency_key: nextKey(env, `roster_${suffix}`),
      work_no: post.hub.work_no,
      slots,
    });
    await waitUntil(() => entered);
    const prep = env.hub.db.prepare("SELECT target FROM operation_log WHERE operation = 'launch_prepare'").get() as {
      target: string;
    };
    return { workNo: post.hub.work_no, preparedId: Number(prep.target.slice('launch:'.length)), release };
  }

  it('C-03: 準備完了後・起動行確定前の中断：起動行はまだ無く、予約は待ちのまま。次の運転で、同じ場所が空なら1回だけ新しい起動番号で起動する', async () => {
    const env = await createRestartableEnv();
    let release: () => void = () => undefined;
    try {
      const prepared = await stopAfterPrepare(env, 'c03_pre_ok');
      const { workNo, preparedId } = prepared;
      release = prepared.release;
      assert.equal((env.hub.db.prepare('SELECT COUNT(*) AS n FROM launches').get() as { n: number }).n, 0);
      const resBefore = env.hub.db.prepare('SELECT status, launch_id FROM launch_reservations').get() as {
        status: string;
        launch_id: number | null;
      };
      assert.equal(resBefore.status, 'waiting');
      assert.equal(resBefore.launch_id, null);

      const r = reopenHubRaw(env);
      try {
        await r.hub.jobs.drainJobs();
        assert.equal(r.launcher.launched.length, 1, '1回だけ起動する');
        assert.ok((r.launcher.launched[0]?.launchId ?? 0) > preparedId, '準備記録の番号を再利用しない');
        const res = r.hub.db.prepare('SELECT status, launch_id FROM launch_reservations').get() as {
          status: string;
          launch_id: number;
        };
        assert.equal(res.status, 'launched');
        assert.equal(res.launch_id, r.launcher.launched[0]?.launchId);
        assert.equal((r.hub.db.prepare('SELECT COUNT(*) AS n FROM launches').get() as { n: number }).n, 1);
        assert.notEqual(
          (r.hub.db.prepare('SELECT state FROM tickets WHERE work_no = ?').get(workNo) as { state: string }).state,
          'paused',
        );
      } finally {
        for (const l of r.launcher.launched) l.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
        await r.hub.close();
      }
    } finally {
      release();
      await closeTestEnv(env);
    }
  });

  it('C-03: 準備完了後・起動行確定前の中断では、新しい名前で作り直して起動まで進み、前の準備物の行は superseded で残る', async () => {
    const env = await createRestartableEnv();
    let release: () => void = () => undefined;
    try {
      const prepared = await stopAfterPrepare(env, 'c03_pre_occ');
      const { workNo } = prepared;
      release = prepared.release;
      const next = new FakeLauncherPort(env.git);
      next.strictClonePaths = true;
      for (const c of env.launcher.clones.keys()) next.occupiedClonePaths.add(c);
      const r = reopenHubRaw(env, { launcher: next });
      try {
        await r.hub.jobs.drainJobs();
        // Issue 51 の 2.3 の 1・2.4：名前は試みのたびに変わるので、前の準備物と重ならず拒否されない
        assert.equal(next.launched.length, 1);
        const t = r.hub.db.prepare('SELECT state, pause_reasons_json FROM tickets WHERE work_no = ?').get(workNo) as {
          state: string;
          pause_reasons_json: string;
        };
        assert.notEqual(t.state, 'paused');
        const statuses = (
          r.hub.db.prepare('SELECT status FROM clones ORDER BY id ASC').all() as Array<{ status: string }>
        ).map((x) => x.status);
        assert.deepEqual(statuses, ['superseded', 'active']);
      } finally {
        await r.hub.close();
      }
    } finally {
      release();
      await closeTestEnv(env);
    }
  });

  it('C-03: 起動行確定後・起動係の started の前の中断：予約は launched のまま再送せず、起動行は hub_restart で終了未確認になり、チケットは一時停止する', async () => {
    const env = await createRestartableEnv();
    let releaseLaunch: () => void = () => undefined;
    try {
      // 起動係が started を返す前に止まる（pgid・開始時刻は台帳に無い）
      let called = 0;
      const launchGate = new Promise<void>((r) => {
        releaseLaunch = r;
      });
      env.launcher.launchCli = async () => {
        called += 1;
        await launchGate;
        return { ok: true as const, result: { exit: { type: 'exit' as const, code: 0, signal: null } } };
      };
      const post = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
        idempotency_key: nextKey(env, 'post_c03_post'),
        project: 'demo',
        requirement: '要件 c03_post',
        acceptance: ['条件'],
      });
      if (post.outcome !== 'accepted') throw new Error('post');
      const workNo = post.hub.work_no;
      await callMcpTool(env.orch.client, 'propose_roster', {
        idempotency_key: nextKey(env, 'roster_c03_post'),
        work_no: workNo,
        slots,
      });
      await waitUntil(() => called === 1);
      const launch = env.hub.db.prepare('SELECT id, pgid, ended_at FROM launches').get() as {
        id: number;
        pgid: number | null;
        ended_at: string | null;
      };
      assert.equal(launch.pgid, null);
      assert.equal(launch.ended_at, null);

      const r = reopenHubRaw(env);
      try {
        await r.hub.jobs.drainJobs();
        assert.equal(r.launcher.launched.length, 0, '同じ予約を送り直さない');
        const res = r.hub.db.prepare('SELECT status, launch_id FROM launch_reservations').get() as {
          status: string;
          launch_id: number;
        };
        assert.equal(res.status, 'launched');
        assert.equal(res.launch_id, launch.id);
        const unc = r.hub.db
          .prepare('SELECT reason FROM launch_end_unconfirmed WHERE launch_id = ?')
          .get(launch.id) as { reason: string };
        assert.equal(unc.reason, 'hub_restart');
        const t = r.hub.db.prepare('SELECT state FROM tickets WHERE work_no = ?').get(workNo) as { state: string };
        assert.equal(t.state, 'paused');
      } finally {
        await r.hub.close();
      }
    } finally {
      releaseLaunch();
      await closeTestEnv(env);
    }
  });
});

describe('Issue 50 C-09・C-11：終了確認の解決・周期走査と、台帳版3移行', () => {
  it('C-09: ハブ停止中に、別の接続（コマンドと同じ形）で終了確認を記録でき、再送は重ならず、次の起動の再開の判子に反映される', async () => {
    const env = await createRestartableEnv();
    try {
      const { workNo, designLaunch } = await openAndProposeRoster(env, 'c09_sep');
      // 異常終了の再現：close せずに別のハブで起動し直し、起動時の照合で終了未確認にする。そのハブも止める
      const r1 = reopenHubRaw(env);
      const unconfirmed = r1.hub.db
        .prepare('SELECT launch_id, reason FROM launch_end_unconfirmed WHERE launch_id = ?')
        .get(designLaunch.launchId) as { launch_id: number; reason: string } | undefined;
      assert.equal(unconfirmed?.reason, 'hub_restart');
      await r1.hub.close();

      const conn = (): DatabaseSync => openLedger(env.dbPath, env.clock.now);
      const noticeCount = (db: DatabaseSync) =>
        (
          db
            .prepare(
              "SELECT COUNT(*) AS c FROM posts WHERE kind = 'notice' AND summary LIKE '%プロセス終了確認を記録しました%'",
            )
            .get() as { c: number }
        ).c;
      const opCount = (db: DatabaseSync) =>
        (
          db
            .prepare(
              "SELECT COUNT(*) AS c FROM operation_log WHERE operation = 'confirm_process_ended' AND result = 'accepted'",
            )
            .get() as { c: number }
        ).c;

      // 停止中のハブに代わって、別の接続で確認を記録する（確認者 UID は実行者）
      const c1 = conn();
      const first = confirmProcessEnded(c1, {
        target: { kind: 'launch', launchId: designLaunch.launchId },
        confirmedByUid: 1000,
        now: env.clock.now(),
      });
      assert.equal(first.ok, true);
      assert.equal(first.ok && first.alreadyConfirmed, false);
      c1.close();
      // 別の接続からの再送は、前の結果を返し、通知・操作記録を重ねない
      const c2 = conn();
      const second = confirmProcessEnded(c2, {
        target: { kind: 'launch', launchId: designLaunch.launchId },
        confirmedByUid: 1000,
        now: env.clock.now(),
      });
      assert.equal(second.ok && second.alreadyConfirmed, true);
      assert.equal(noticeCount(c2), 1);
      assert.equal(opCount(c2), 1);
      c2.close();

      // 次の起動で、確認が再開の判子の判定に反映される
      const r2 = reopenHubRaw(env);
      try {
        const res = await resumeTicket(r2.hub, nextKey(env, 'c09_sep_res'), workNo);
        assert.equal(res.outcome, 'accepted', JSON.stringify(res));
        assert.equal(noticeCount(r2.hub.db), 1);
        assert.equal(opCount(r2.hub.db), 1);
      } finally {
        await r2.hub.close();
      }
    } finally {
      await closeTestEnv(env);
    }
  });

  it('C-09: 同一チケット 2起動の終了未確認、停止中・運転中の確認、重複・拒否条件、周期1秒走査の自動拾い', async () => {
    const env = await createRestartableEnv({ startTimers: true });
    try {
      // 同一チケットに 2起動（design と build の 2枠で未確認）を作り、さらに別理由や通常終了も確認
      const { workNo, designLaunch } = await openAndProposeRoster(env, 'c09_1');
      const buildLaunch = await completeDesignAndApprove(env, workNo, designLaunch);
      // 設計を答え用で再起動して「設計 + 製造の 2起動が未終了」にする
      await callMcpTool(env.orch.client, 'post_message', {
        idempotency_key: nextKey(env, 'c09q'),
        work_no: workNo,
        kind: 'question',
        to: ['design'],
        summary: '2起動同時用質問',
      });
      await env.hub.jobs.drainJobs();
      const designAnsLaunch = env.launcher.launched.at(-1);
      assert.ok(designAnsLaunch !== undefined && designAnsLaunch.launchId !== buildLaunch.launchId);

      // 通常終了した起動 (designLaunch) への confirmProcessEnded は not_unconfirmed で拒否
      const notUnconf = confirmProcessEnded(env.hub.db, {
        target: { kind: 'launch', launchId: designLaunch.launchId },
        confirmedByUid: 1000,
        now: env.clock.now(),
      });
      assert.equal(notUnconf.ok, false);
      if (!notUnconf.ok) assert.equal(notUnconf.condition, 'not_unconfirmed');

      // 未知番号・稼働中（ended_at IS NULL）への拒否
      const unk = confirmProcessEnded(env.hub.db, {
        target: { kind: 'launch', launchId: 999999 },
        confirmedByUid: 1000,
        now: env.clock.now(),
      });
      assert.equal(unk.ok, false);
      if (!unk.ok) assert.equal(unk.condition, 'unknown_target');

      const stillRun = confirmProcessEnded(env.hub.db, {
        target: { kind: 'launch', launchId: buildLaunch.launchId },
        confirmedByUid: 1000,
        now: env.clock.now(),
      });
      assert.equal(stillRun.ok, false);
      if (!stillRun.ok) assert.equal(stillRun.condition, 'still_running');

      // 2起動が開いたまま 2回再起動（close なし）
      env.clock.advanceMs(5000);
      const r1 = reopenHubRaw(env);
      await r1.hub.close();
      env.clock.advanceMs(5000);
      const r2 = reopenHubRaw(env, { startTimers: true });
      try {
        assert.equal(
          (r2.hub.db.prepare('SELECT COUNT(*) AS c FROM launch_end_unconfirmed').get() as { c: number }).c,
          2,
        );
        // 旧識別子は失効したまま
        const connOld = await connectInMemoryMcp(r2.hub, buildLaunch.token, ORCH_TOK);
        const claimOld = await callMcpTool(connOld.client, 'claim_contract', { idempotency_key: 'old_tok_chk' });
        assert.equal(claimOld.outcome, 'rejected');
        if (claimOld.outcome === 'rejected') assert.equal(claimOld.rejection.category, 'revoked');
        await connOld.close();

        // ハブ停止状態と同等の直接 DB 確認（1件目：designAnsLaunch）
        const c1 = confirmProcessEnded(r2.hub.db, {
          target: { kind: 'launch', launchId: designAnsLaunch.launchId },
          confirmedByUid: 1000,
          now: env.clock.now(),
        });
        assert.equal(c1.ok, true);
        if (c1.ok) assert.equal(c1.alreadyConfirmed, false);

        // 重複申告してもログと通知が増えない（alreadyConfirmed: true）
        const logsBefore = (
          r2.hub.db
            .prepare("SELECT COUNT(*) AS c FROM operation_log WHERE operation = 'confirm_process_ended'")
            .get() as {
            c: number;
          }
        ).c;
        const c1Dup = confirmProcessEnded(r2.hub.db, {
          target: { kind: 'launch', launchId: designAnsLaunch.launchId },
          confirmedByUid: 1000,
          now: env.clock.now(),
        });
        assert.equal(c1Dup.ok, true);
        if (c1Dup.ok) assert.equal(c1Dup.alreadyConfirmed, true);
        assert.equal(
          (
            r2.hub.db
              .prepare("SELECT COUNT(*) AS c FROM operation_log WHERE operation = 'confirm_process_ended'")
              .get() as { c: number }
          ).c,
          logsBefore,
        );

        // 1件だけ残っている状態ではまだ slot_end_unconfirmed で再開不可
        const resHalf = await resumeTicket(r2.hub, nextKey(env, 'half_res'), workNo);
        assert.equal(resHalf.outcome, 'rejected');
        if (resHalf.outcome === 'rejected') assert.equal(resHalf.rejection.condition, 'slot_end_unconfirmed');

        // 2件目確認（ただし他の解決できない理由を一時的に混ぜると pause_reason_unresolved になることも確認）
        const c2 = confirmProcessEnded(r2.hub.db, {
          target: { kind: 'launch', launchId: buildLaunch.launchId },
          confirmedByUid: 1001,
          now: env.clock.now(),
        });
        assert.equal(c2.ok, true);
        r2.hub.db
          .prepare(`UPDATE tickets SET pause_reasons_json = '["hub_restart","quota"]' WHERE work_no = ?`)
          .run(workNo);
        const resBlockedReason = await resumeTicket(r2.hub, nextKey(env, 'res_reason'), workNo);
        assert.equal(resBlockedReason.outcome, 'rejected');
        if (resBlockedReason.outcome === 'rejected') {
          assert.equal(resBlockedReason.rejection.condition, 'pause_reason_unresolved');
        }

        // 理由を戻して再開し、notifyLaunchScanner を呼ばずに 1秒定期走査で予約が拾われることを確かめる
        r2.hub.db.prepare(`UPDATE tickets SET pause_reasons_json = '["hub_restart"]' WHERE work_no = ?`).run(workNo);
        r2.hub.jobs.setScannerPausedForTest(true);
        const launchesBeforeTick = r2.launcher.launched.length;
        const resOk = await resumeTicket(r2.hub, nextKey(env, 'res_ok'), workNo);
        assert.equal(resOk.outcome, 'accepted');
        // 再開直後はまだ起動されていない（scannerPaused のため）
        assert.equal(r2.launcher.launched.length, launchesBeforeTick);
        // notify=false で pause だけ解除し、1秒定期走査（eventsTimer）が拾うのを待つ
        r2.hub.jobs.setScannerPausedForTest(false, false);
        await waitUntil(() => r2.launcher.launched.length > launchesBeforeTick, 3000);
      } finally {
        for (const l of r2.launcher.launched) l.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
        await r2.hub.close();
      }
    } finally {
      await closeTestEnv(env);
    }
  });

  it('C-11: 空の版0・旧版1/2・版3の初期化と移行、証拠①②の1起動1行、Git/起動係非呼出し、ロールバック、異常/未知版拒否', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-c11-'));
    try {
      // 1) 空の版0 → 今の版 (21表)
      const emptyV0 = path.join(tmpDir, 'empty-v0.db');
      const d0 = openLedger(emptyV0);
      assert.equal((d0.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, USER_VERSION);
      d0.close();

      // 2) 異常な版0（中途半端なテーブルだけあり user_version=0）→ 拒否
      const badV0 = path.join(tmpDir, 'bad-v0.db');
      const rawBad0 = new DatabaseSync(badV0);
      rawBad0.exec('CREATE TABLE leftover (id INTEGER PRIMARY KEY) STRICT;');
      rawBad0.close();
      assert.throws(() => openLedger(badV0), /既存のオブジェクトが残っているため/);

      // 3) 未知の版5 → 拒否
      const v5 = path.join(tmpDir, 'unknown-v5.db');
      const d5 = new DatabaseSync(v5);
      for (const ddl of LEDGER_DDL) d5.exec(ddl);
      d5.exec('PRAGMA user_version = 5;');
      d5.close();
      assert.throws(() => openLedger(v5), /台帳の版が一致しません/);

      // 4) 旧版2 → 版3 移行：証拠①② 1起動1行、両方該当でも1行、旧停止拒否のみでは移さない、closed wake と reserved 引継ぎ
      const v2Path = path.join(tmpDir, 'v2.db');
      const raw2 = new DatabaseSync(v2Path);
      raw2.exec('PRAGMA foreign_keys = OFF;');
      const v2Ddl = ledgerDdlV2();
      for (const ddl of v2Ddl) raw2.exec(ddl);
      const now = '2026-12-09T00:00:00.000Z';
      raw2.exec(`
        INSERT INTO projects (id, name, repo_path, default_base_branch, operation_mode, supervisor_git_name, supervisor_git_email, created_at)
        VALUES (1, 'demo', '/repo', 'main', 'trial', 'S', 's@example.invalid', '${now}');
        INSERT INTO tickets (id, project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by, state, route, return_count, paused_from_state, pause_reasons_json, last_transition_seq, created_at, updated_at)
        VALUES
          (1, 1, 1, 'NRK-0000013', 'r1', '[]', 'main', 'noraneko/NRK-0000013', 'orchestrator', 'paused', 'normal', 0, 'building', '["cli_failure"]', 2, '${now}', '${now}'),
          (2, 1, 2, 'NRK-0000027', 'r2', '[]', 'main', 'noraneko/NRK-0000027', 'orchestrator', 'awaiting_design_approval', 'normal', 0, NULL, '[]', 2, '${now}', '${now}');
        INSERT INTO posts (id, ticket_id, thread_seq, kind, author_kind, author_ref, to_json, summary, refs_json, at)
        VALUES (1, 1, 1, 'order', 'orchestrator', 'orchestrator', '[]', 's', '[]', '${now}'),
               (2, 2, 1, 'order', 'orchestrator', 'orchestrator', '[]', 's2', '[]', '${now}');
        INSERT INTO rosters (id, ticket_id, version, proposed_by, independence_ok, independence_detail_json, created_at)
        VALUES (1, 1, 1, 'orchestrator', 1, '{}', '${now}'),
               (2, 2, 1, 'orchestrator', 1, '{}', '${now}');
        INSERT INTO roster_slots (id, roster_id, phase, is_lead, vendor, cli, model, model_vendor, in_table)
        VALUES (1, 1, 'design', 1, 'anthropic', 'claude', 'm', 'anthropic', 1),
               (2, 2, 'design', 1, 'anthropic', 'claude', 'm', 'anthropic', 1);
        INSERT INTO clones (id, slot_id, path, owner_user, base_commit, created_at)
        VALUES (1, 1, '/c1', 'w', '${COMMIT_BASE}', '${now}'),
               (2, 2, '/c2', 'w', '${COMMIT_BASE}', '${now}');
        INSERT INTO assignees (id, slot_id, vendor, model, tags_json, available, git_author_name, git_author_email, assigned_at)
        VALUES (1, 1, 'anthropic', 'm', '[]', 1, 'n', 'e@example.invalid', '${now}'),
               (2, 2, 'anthropic', 'm', '[]', 1, 'n', 'e@example.invalid', '${now}');
        INSERT INTO launches (id, assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json, home, path_env, clone_id, deadline_at, started_at, ended_at, end_reason, revoked_at, revoke_reason, purpose)
        VALUES
          -- id=10: 証拠①のみ
          (10, 1, 1, 1, 1, '${'a'.repeat(64)}', 'w', 'claude', '[]', '/h', '/usr/bin', 1, '${now}', '${now}', '${now}', 'timeout', '${now}', 'killed', 'work'),
          -- id=11: 証拠②のみ
          (11, 1, 1, 1, 2, '${'b'.repeat(64)}', 'w', 'claude', '[]', '/h', '/usr/bin', 1, '${now}', '${now}', '${now}', 'killed', '${now}', 'hub_restart', 'work'),
          -- id=12: 証拠①と②の両方 ＋ さらにまだ未終了で再起動照合にも当たるケースを検証するため id=13 で未終了+証拠①
          (12, 1, 1, 1, 3, '${'c'.repeat(64)}', 'w', 'claude', '[]', '/h', '/usr/bin', 1, '${now}', '${now}', '${now}', 'killed', '${now}', 'hub_restart', 'work'),
          -- id=13: 証拠①かつ未終了 (ended_at IS NULL)
          (13, 1, 1, 1, 4, '${'d'.repeat(64)}', 'w', 'claude', '[]', '/h', '/usr/bin', 1, '${now}', '${now}', NULL, NULL, NULL, NULL, 'work'),
          -- id=14: 旧停止拒否ログだけの起動（移行対象外）
          (14, 1, 1, 1, 5, '${'e'.repeat(64)}', 'w', 'claude', '[]', '/h', '/usr/bin', 1, '${now}', '${now}', '${now}', 'killed', '${now}', 'killed', 'work');
        INSERT INTO operation_log (at, caller_kind, caller_ref, operation, target, result, reject_category, detail)
        VALUES
          ('${now}', 'hub', 'hub', 'boot_close_launch', 'launch:10', 'accepted', NULL, '{}'),
          ('${now}', 'hub', 'hub', 'boot_close_launch', 'launch:12', 'accepted', NULL, '{}'),
          ('${now}', 'hub', 'hub', 'boot_close_launch', 'launch:13', 'accepted', NULL, '{}'),
          ('${now}', 'hub', 'hub', 'kill_process_group', 'launch:14', 'rejected', 'transient', '{"condition":"kill_remaining"}');
        INSERT INTO wake_requests (id, ticket_id, slot_id, cause, post_id, status, created_at, launch_id, closed_at, close_reason)
        VALUES
          (1, 2, 2, 'mention', 2, 'superseded', '${now}', NULL, '${now}', 'old'),
          (2, 2, 2, 'mention', 2, 'reserved', '${now}', NULL, NULL, NULL);
        PRAGMA user_version = 2;
        PRAGMA foreign_keys = ON;
      `);
      raw2.close();

      // openLedger で移行（Git・LauncherPort は渡さないため呼ばれることは構造上不可能）
      const migDb = openLedger(v2Path, () => '2026-12-12T01:00:00.000Z');
      assert.equal((migDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, USER_VERSION);
      const leuRows = migDb
        .prepare('SELECT launch_id, reason FROM launch_end_unconfirmed ORDER BY launch_id ASC')
        .all() as Array<{ launch_id: number; reason: string }>;
      assert.deepEqual(
        leuRows.map((r) => ({ ...r })),
        [
          { launch_id: 10, reason: 'legacy_boot_close' },
          { launch_id: 11, reason: 'legacy_boot_close' },
          { launch_id: 12, reason: 'legacy_boot_close' },
          { launch_id: 13, reason: 'legacy_boot_close' },
        ],
      );
      // 1件だけ confirmProcessEnded を通し、次の hub 起動後もその確認済み行・理由が保たれることも検証する
      const c10 = confirmProcessEnded(migDb, {
        target: { kind: 'launch', launchId: 10 },
        confirmedByUid: 1000,
        now: '2026-12-12T01:00:05.000Z',
      });
      assert.equal(c10.ok, true);
      migDb.close();

      // 移行後、ハブとして起動（ledger_v3_recovery と 起動時照合の通知が1回だけ成立）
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
        now: () => '2026-12-12T02:00:00.000Z',
        startPeriodicMergeCheck: false,
      });
      assert.equal(git.calls.length, 0);
      assert.equal(launcher.calls.length, 0);
      assert.equal(verifyApprovalChain(hub.db).ok, true);
      // id=10 の確認済み行が保たれていること
      const r10 = hub.db
        .prepare('SELECT reason, confirmed_at FROM launch_end_unconfirmed WHERE launch_id = 10')
        .get() as { reason: string; confirmed_at: string | null };
      assert.equal(r10.reason, 'legacy_boot_close');
      assert.equal(r10.confirmed_at, '2026-12-12T01:00:05.000Z');
      // id=13（移行行＋未終了）も launch_end_unconfirmed は1行のみ（conflict do nothing）で、既存理由保たれる
      const r13 = hub.db.prepare('SELECT reason FROM launch_end_unconfirmed WHERE launch_id = 13').get() as {
        reason: string;
      };
      assert.equal(r13.reason, 'legacy_boot_close');
      // 旧 wake_requests の closed は保持、reserved は pending（または ticket 2 が対象外なので pending！）へ変換
      const wk1 = hub.db.prepare('SELECT status FROM wake_requests WHERE id = 1').get() as { status: string };
      const wk2 = hub.db.prepare('SELECT status FROM wake_requests WHERE id = 2').get() as { status: string };
      assert.equal(wk1.status, 'superseded');
      assert.equal(wk2.status, 'pending');
      assert.equal(
        (
          hub.db.prepare("SELECT COUNT(*) AS c FROM operation_log WHERE operation = 'ledger_v3_recovery'").get() as {
            c: number;
          }
        ).c,
        1,
      );
      await hub.close();

      // 5) 移行途中の失敗（外部キー不整合がある v2 DB）でトランザクション全体がロールバックされ v2 のまま残る
      const rollbackV2 = path.join(tmpDir, 'rollback-v2.db');
      const rBad = new DatabaseSync(rollbackV2);
      rBad.exec('PRAGMA foreign_keys = OFF;');
      for (const ddl of v2Ddl) rBad.exec(ddl);
      // 存在しない ticket_id=999 を指す不正行を入れて check_runs FK チェックに引っ掛ける
      rBad.exec(`
        INSERT INTO check_runs (id, ticket_id, target_commit, os_user, started_at)
        VALUES (1, 999, '${COMMIT_BASE}', 'w', '${now}');
        PRAGMA user_version = 2;
        PRAGMA foreign_keys = ON;
      `);
      rBad.close();
      assert.throws(() => openLedger(rollbackV2), /外部キー検査/);
      const verifyAfterRollback = new DatabaseSync(rollbackV2);
      assert.equal(
        (verifyAfterRollback.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
        2,
      );
      assert.equal(
        verifyAfterRollback
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='launch_reservations'")
          .get(),
        undefined,
      );
      verifyAfterRollback.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Issue 50 C-10：起動係の生成自体の失敗', () => {
  it('C-10: 起動係を生成できなかった（not_started）起動は launch_failed で閉じ、cli_failure で一時停止し、終了未確認を作らない', async () => {
    const env = await createRestartableEnv();
    try {
      // ポートの口が not_started を返す（起動係の生成前の失敗。launcher-port の spawn 失敗と同じ形）
      env.launcher.launchCli = async () => ({
        ok: false,
        error: { code: 'internal', message: '起動係の実行に失敗しました' },
        stop_outcome: { status: 'not_started' },
      });
      const post = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
        idempotency_key: nextKey(env, 'post_c10_spawn'),
        project: 'demo',
        requirement: '要件 c10_spawn',
        acceptance: ['条件'],
      });
      if (post.outcome !== 'accepted') throw new Error('post failed');
      const workNo = post.hub.work_no;
      await callMcpTool(env.orch.client, 'propose_roster', {
        idempotency_key: nextKey(env, 'roster_c10_spawn'),
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await env.hub.jobs.drainJobs();
      const launch = env.hub.db
        .prepare(
          'SELECT l.end_reason, l.revoke_reason FROM launches l JOIN tickets t ON t.id = l.ticket_id WHERE t.work_no = ?',
        )
        .get(workNo) as { end_reason: string; revoke_reason: string };
      assert.equal(launch.end_reason, 'launch_failed');
      assert.equal(launch.revoke_reason, 'exited');
      assert.equal(
        (env.hub.db.prepare('SELECT COUNT(*) AS n FROM launch_end_unconfirmed').get() as { n: number }).n,
        0,
      );
      const t = env.hub.db.prepare('SELECT state, pause_reasons_json FROM tickets WHERE work_no = ?').get(workNo) as {
        state: string;
        pause_reasons_json: string;
      };
      assert.equal(t.state, 'paused');
      assert.deepEqual(JSON.parse(t.pause_reasons_json), ['cli_failure']);
    } finally {
      await closeTestEnv(env);
    }
  });
});
