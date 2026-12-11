import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { WorkNo } from '../../src/contracts/common.ts';
import type { Envelope } from '../../src/contracts/envelope.ts';
import { createHub, hashToken, insertPost } from '../../src/hub/index.ts';
import {
  COMMIT_BUILD_1,
  COMMIT_BUILD_1_DELIV,
  COMMIT_DESIGN_1,
  COMMIT_DESIGN_1_DELIV,
  callMcpTool,
  connectInMemoryMcp,
  createTestWorkerRuntime,
  FakeClock,
  FakeHubGitPort,
  FakeLauncherPort,
  type LaunchedWorkerRecord,
  makeTestConfig,
} from './fakes.ts';

// Issue 33 の H（設計書 4.9、AC-H1・AC-H2）：
// 引数の文は作業用のまま（register → claim_contract → 納品／判定）である。
// 再開の判子の後の起動と、回答が付いた後の再起動で、担当がその文どおりに呼び直したとき、ハブが何を返し、
// 先の納品・判定まで進めるかを、ハブの操作を直接呼んで確かめる（待受けを使わない）。

type Phase = 'design' | 'build' | 'accept';

interface Env {
  tmpDir: string;
  clock: FakeClock;
  git: FakeHubGitPort;
  launcher: FakeLauncherPort;
  hub: ReturnType<typeof createHub>;
  orch: Awaited<ReturnType<typeof connectInMemoryMcp>>;
  orchToken: string;
  seq: number;
}

async function makeEnv(): Promise<Env> {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-i33h-'));
  const clock = new FakeClock();
  const git = new FakeHubGitPort();
  const launcher = new FakeLauncherPort(git);
  const orchToken = 'orch-token-issue33h';
  const hub = createHub({
    dbPath: ':memory:',
    config: makeTestConfig({ wait_for_event_timeout_ms: 300 }),
    orchestratorTokenHash: hashToken(orchToken),
    hubHomeDir: tmpDir,
    launcher,
    git,
    workerRuntime: createTestWorkerRuntime(tmpDir),
    now: clock.now,
  });
  const orch = await connectInMemoryMcp(hub, orchToken, orchToken);
  return { tmpDir, clock, git, launcher, hub, orch, orchToken, seq: 0 };
}

async function closeEnv(env: Env): Promise<void> {
  env.launcher.killRemaining = 0;
  env.launcher.killGate = null;
  env.launcher.startedGate = null;
  await env.orch.close();
  const closing = env.hub.close();
  for (const rec of env.launcher.launched) {
    rec.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
  }
  await closing;
  rmSync(env.tmpDir, { recursive: true, force: true });
}

function key(env: Env, prefix: string): string {
  env.seq += 1;
  return `${prefix}_${String(env.seq).padStart(5, '0')}`;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await sleep(5);
  }
  throw new Error('待機条件が時間内に満たされませんでした');
}

function ticketState(env: Env, workNo: WorkNo): string {
  return (env.hub.db.prepare('SELECT state FROM tickets WHERE work_no = ?').get(workNo) as { state: string }).state;
}

function launchRows(env: Env, workNo: WorkNo, phase: Phase) {
  return env.hub.db
    .prepare(
      `SELECT l.id, l.purpose, l.generation, l.ended_at FROM launches l
       JOIN roster_slots rs ON rs.id = l.slot_id JOIN tickets t ON t.id = l.ticket_id
       WHERE t.work_no = ? AND rs.phase = ? ORDER BY l.id`,
    )
    .all(workNo, phase) as unknown as Array<{
    id: number;
    purpose: string;
    generation: number;
    ended_at: string | null;
  }>;
}

function recOf(env: Env, workNo: WorkNo, phase: Phase): LaunchedWorkerRecord {
  const last = launchRows(env, workNo, phase).at(-1);
  assert.ok(last !== undefined, `${phase} の起動記録がありません`);
  const rec = env.launcher.launched.find((r) => r.launchId === last.id);
  assert.ok(rec !== undefined, `${phase} の起動の代役の記録がありません`);
  return rec;
}

async function waitEnded(env: Env, launchId: number): Promise<void> {
  await waitUntil(
    () =>
      (env.hub.db.prepare('SELECT ended_at FROM launches WHERE id = ?').get(launchId) as { ended_at: string | null })
        .ended_at !== null,
  );
}

async function finishLaunch(env: Env, rec: LaunchedWorkerRecord, code: number): Promise<void> {
  assert.ok(rec.resolveExit !== undefined, '終了の合図を受ける状態ではありません');
  rec.resolveExit({ type: 'exit', code, signal: null });
  await waitEnded(env, rec.launchId);
  await env.hub.jobs.drainJobs();
}

async function openTicket(env: Env): Promise<WorkNo> {
  const post = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
    idempotency_key: key(env, 'post'),
    project: 'demo',
    requirement: 'Issue 33 H の試験',
    acceptance: ['条件'],
  });
  if (post.outcome !== 'accepted') throw new Error('起票に失敗しました');
  return post.hub.work_no;
}

async function proposeRoster(env: Env, workNo: WorkNo): Promise<void> {
  await callMcpTool(env.orch.client, 'propose_roster', {
    idempotency_key: key(env, 'roster'),
    work_no: workNo,
    slots: [
      { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
      { phase: 'build', cli: 'codex', model: 'gpt-5' },
      { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
    ],
  });
  await env.hub.jobs.drainJobs();
}

// 担当の名義で、納品（設計・製造）まで通す
async function deliver(env: Env, rec: LaunchedWorkerRecord, phase: 'design' | 'build'): Promise<void> {
  const conn = await connectInMemoryMcp(env.hub, rec.token, env.orchToken);
  try {
    await callMcpTool(conn.client, 'claim_contract', { idempotency_key: key(env, 'claim') });
    if (phase === 'design') {
      env.launcher.setCloneHead(rec.clonePath, COMMIT_DESIGN_1);
      env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      env.git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# Design');
      const res = await callMcpTool(conn.client, 'submit_deliverable', {
        idempotency_key: key(env, 'deliv'),
        target_commit: COMMIT_DESIGN_1,
        report: { summary: '設計書', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
      assert.equal(res.outcome, 'accepted');
    } else {
      env.launcher.setCloneHead(rec.clonePath, COMMIT_BUILD_1);
      env.launcher.nextDeliveryMap.set(COMMIT_BUILD_1, COMMIT_BUILD_1_DELIV);
      const res = await callMcpTool(conn.client, 'submit_deliverable', {
        idempotency_key: key(env, 'deliv'),
        target_commit: COMMIT_BUILD_1,
        report: {
          summary: '実装',
          refs: [{ commit: COMMIT_BUILD_1 }],
          verification_done: [],
          not_verified: [],
          subagents_used: false,
        },
      });
      assert.equal(res.outcome, 'accepted');
    }
  } finally {
    await conn.close();
  }
  await env.hub.jobs.drainJobs();
  await waitEnded(env, rec.launchId);
}

// 指定の相の担当の、最初の起動が走っている状態まで進める
async function toPhase(env: Env, phase: Phase): Promise<WorkNo> {
  const workNo = await openTicket(env);
  await proposeRoster(env, workNo);
  if (phase === 'design') return workNo;
  await deliver(env, recOf(env, workNo, 'design'), 'design');
  const ar = await callMcpTool<{ request_id: number }>(env.orch.client, 'submit_approval_request', {
    idempotency_key: key(env, 'areq'),
    work_no: workNo,
    design_commit: COMMIT_DESIGN_1_DELIV,
    design_doc_path: 'docs/design.md',
    key_points: '要点',
    open_questions: [],
    deferred_points: 'なし',
  });
  if (ar.outcome !== 'accepted') throw new Error('承認依頼に失敗しました');
  const res = await env.hub.stamps.submitDesignApproval(
    {
      decision: 'approve',
      idempotency_key: key(env, 'stamp'),
      work_no: workNo,
      shown_target: { design_commit: COMMIT_DESIGN_1_DELIV, roster_version: 1, approval_request_id: ar.hub.request_id },
      answers: [],
      post_build_review: false,
      approval_scope: 'until_merge_declaration',
    },
    { session_ref: 'sup-sess-i33h' },
  );
  assert.equal(res.outcome, 'accepted');
  await env.hub.jobs.drainJobs();
  if (phase === 'build') return workNo;
  await deliver(env, recOf(env, workNo, 'build'), 'build');
  return workNo;
}

async function claimFirst(env: Env, rec: LaunchedWorkerRecord): Promise<void> {
  const conn = await connectInMemoryMcp(env.hub, rec.token, env.orchToken);
  try {
    const res = await callMcpTool(conn.client, 'claim_contract', { idempotency_key: key(env, 'claim1') });
    assert.equal(res.outcome, 'accepted');
  } finally {
    await conn.close();
  }
}

interface Observed {
  register: string;
  claim: string;
  claimState: string | null;
  finish: string;
}

function brief(res: Envelope<unknown>): string {
  return res.outcome === 'rejected' ? `rejected(${res.rejection.condition})` : res.outcome;
}

// 新しい起動の識別子で、今の引数の文どおりに register → claim_contract → 納品／判定を呼ぶ
async function reinvoke(env: Env, rec: LaunchedWorkerRecord, phase: Phase): Promise<Observed> {
  const conn = await connectInMemoryMcp(env.hub, rec.token, env.orchToken);
  try {
    const reg = await callMcpTool(conn.client, 'register', { display_name: '試験の担当' });
    const claim = await callMcpTool<{ state: string }>(conn.client, 'claim_contract', {
      idempotency_key: key(env, 'claim2'),
    });
    let finish: Envelope<unknown>;
    if (phase === 'accept') {
      finish = await callMcpTool(conn.client, 'submit_verdict', {
        idempotency_key: key(env, 'verdict'),
        verdict: 'pass',
        target_commit: COMMIT_BUILD_1_DELIV,
        summary: '合格',
      });
    } else if (phase === 'design') {
      env.launcher.setCloneHead(rec.clonePath, COMMIT_DESIGN_1);
      env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
      env.git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# Design');
      finish = await callMcpTool(conn.client, 'submit_deliverable', {
        idempotency_key: key(env, 'deliv2'),
        target_commit: COMMIT_DESIGN_1,
        report: { summary: '設計書', refs: [], verification_done: [], not_verified: [], subagents_used: false },
        design: { doc_path: 'docs/design.md' },
      });
    } else {
      env.launcher.setCloneHead(rec.clonePath, COMMIT_BUILD_1);
      env.launcher.nextDeliveryMap.set(COMMIT_BUILD_1, COMMIT_BUILD_1_DELIV);
      finish = await callMcpTool(conn.client, 'submit_deliverable', {
        idempotency_key: key(env, 'deliv2'),
        target_commit: COMMIT_BUILD_1,
        report: {
          summary: '実装',
          refs: [{ commit: COMMIT_BUILD_1 }],
          verification_done: [],
          not_verified: [],
          subagents_used: false,
        },
      });
    }
    return {
      register: brief(reg),
      claim: brief(claim),
      claimState: claim.outcome === 'rejected' ? null : (claim.hub?.state ?? null),
      finish: brief(finish),
    };
  } finally {
    await conn.close();
  }
}

// 出力の確認に使う。観測した応答の型（受理・返し直し・拒否）を、そのまま照合する
function assertProceeds(obs: Observed, phase: Phase): void {
  assert.ok(['accepted', 'unchanged'].includes(obs.register), `register: ${obs.register}`);
  assert.equal(obs.claim, 'unchanged', 'claim_contract の呼び直しは同じ結果の返し直し');
  assert.equal(obs.claimState, phase === 'design' ? 'designing' : phase === 'build' ? 'building' : 'accepting');
  assert.equal(obs.finish, 'accepted', `${phase} の納品・判定: ${obs.finish}`);
}

describe('Issue 33 H：再開の後の起動での呼び直し（AC-H1）', () => {
  for (const phase of ['design', 'build', 'accept'] as const) {
    it(`${phase}：cli_failure で一時停止し、再開した後の新しい起動で register・claim_contract が通り、納品・判定が受理される`, async () => {
      const env = await makeEnv();
      try {
        const workNo = await toPhase(env, phase);
        const first = recOf(env, workNo, phase);
        await claimFirst(env, first);
        await finishLaunch(env, first, 1);
        assert.equal(ticketState(env, workNo), 'paused');
        const check = await env.hub.stamps.getStampCheck(workNo);
        assert.equal(check.outcome, 'unchanged');
        if (check.outcome !== 'unchanged') return;
        const res = await env.hub.stamps.submitResume(
          {
            idempotency_key: key(env, 'resume'),
            work_no: workNo,
            shown_target: {
              state: 'paused',
              last_transition_seq: (
                env.hub.db.prepare('SELECT last_transition_seq AS s FROM tickets WHERE work_no = ?').get(workNo) as {
                  s: number;
                }
              ).s,
            },
            shown_clones: check.hub.clones,
          },
          { session_ref: 'sup-sess-i33h' },
        );
        assert.equal(res.outcome, 'accepted');
        await env.hub.jobs.drainJobs();
        const rows = launchRows(env, workNo, phase);
        assert.equal(rows.length, 2, '再開の後に起動が1つ増える');
        assert.equal(rows[1]?.purpose, 'work');
        const second = recOf(env, workNo, phase);
        assert.notEqual(second.launchId, first.launchId);
        const obs = await reinvoke(env, second, phase);
        assertProceeds(obs, phase);
      } finally {
        await closeEnv(env);
      }
    });
  }
});

describe('Issue 33 H：回答が付いた後の再起動での呼び直し（AC-H2）', () => {
  for (const phase of ['design', 'build', 'accept'] as const) {
    it(`${phase}：回答が付いて起こし直された work の起動で register・claim_contract が通り、納品・判定が受理される`, async () => {
      const env = await makeEnv();
      try {
        const workNo = await toPhase(env, phase);
        const first = recOf(env, workNo, phase);
        await claimFirst(env, first);
        const ticket = env.hub.db.prepare('SELECT id FROM tickets WHERE work_no = ?').get(workNo) as { id: number };
        const slot = env.hub.db
          .prepare(
            `SELECT rs.id FROM roster_slots rs JOIN rosters r ON r.id = rs.roster_id
             WHERE r.ticket_id = ? AND rs.phase = ?`,
          )
          .get(ticket.id, phase) as { id: number };
        const asg = env.hub.db.prepare('SELECT id FROM assignees WHERE slot_id = ?').get(slot.id) as { id: number };
        const { postId: q } = insertPost(env.hub.db, {
          ticketId: ticket.id,
          kind: 'question',
          authorKind: 'assignee',
          authorRef: String(asg.id),
          to: ['orchestrator'] as never,
          summary: '試験用の質問',
          refs: [],
          at: env.clock.now(),
        });
        const ans = await callMcpTool(env.orch.client, 'post_message', {
          idempotency_key: key(env, 'msg'),
          work_no: workNo,
          kind: 'answer',
          summary: '回答です',
          reply_to_post_id: q,
        });
        assert.equal(ans.outcome, 'accepted');
        await finishLaunch(env, first, 0);
        await waitUntil(() => launchRows(env, workNo, phase).length === 2);
        await env.hub.jobs.drainJobs();
        const rows = launchRows(env, workNo, phase);
        assert.equal(rows[1]?.purpose, 'work');
        const second = recOf(env, workNo, phase);
        const obs = await reinvoke(env, second, phase);
        assertProceeds(obs, phase);
      } finally {
        await closeEnv(env);
      }
    });
  }
});
