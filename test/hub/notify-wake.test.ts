import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { HubConfig, WorkNo } from '../../src/contracts/common.ts';
import { LEDGER_DDL } from '../../src/contracts/ledger-schema.ts';
import type { WaitForEventHubOutput } from '../../src/contracts/mcp-tools.ts';
import type { BoardOutput } from '../../src/contracts/ui-api.ts';
import { createHub, hashToken, insertPost, openLedger } from '../../src/hub/index.ts';
import { startStampUi } from '../../src/ui/index.ts';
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

// Issue 16（統括への通知と、質問での担当の起動）の受け入れ試験 A-01〜A-22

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

async function makeEnv(opts: { config?: Partial<HubConfig>; dbPath?: string } = {}): Promise<Env> {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-i16-'));
  const clock = new FakeClock();
  const git = new FakeHubGitPort();
  const launcher = new FakeLauncherPort(git);
  const orchToken = 'orch-token-issue16';
  const hub = createHub({
    dbPath: opts.dbPath ?? ':memory:',
    config: makeTestConfig({ wait_for_event_timeout_ms: 300, ...(opts.config ?? {}) }),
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
  await env.orch.close();
  await env.hub.close();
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

async function openTicket(env: Env, requirement = 'Issue 16 の試験'): Promise<WorkNo> {
  const post = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
    idempotency_key: key(env, 'post'),
    project: 'demo',
    requirement,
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

interface TicketRowLite {
  id: number;
  state: string;
  paused_from_state: string | null;
  pause_reasons_json: string;
  last_transition_seq: number;
}

function ticketOf(env: Env, workNo: WorkNo): TicketRowLite {
  return env.hub.db
    .prepare(
      'SELECT id, state, paused_from_state, pause_reasons_json, last_transition_seq FROM tickets WHERE work_no = ?',
    )
    .get(workNo) as unknown as TicketRowLite;
}

interface LaunchLite {
  id: number;
  slot_id: number;
  generation: number;
  purpose: string;
  end_reason: string | null;
  exit_code: number | null;
  ended_at: string | null;
  started_at: string;
  revoke_reason: string | null;
}

function launchRows(env: Env): LaunchLite[] {
  return env.hub.db
    .prepare(
      'SELECT id, slot_id, generation, purpose, end_reason, exit_code, ended_at, started_at, revoke_reason FROM launches ORDER BY id',
    )
    .all() as unknown as LaunchLite[];
}

interface WakeLite {
  id: number;
  slot_id: number;
  cause: string;
  post_id: number;
  status: string;
  launch_id: number | null;
  close_reason: string | null;
}

function wakeRows(env: Env): WakeLite[] {
  return env.hub.db
    .prepare('SELECT id, slot_id, cause, post_id, status, launch_id, close_reason FROM wake_requests ORDER BY id')
    .all() as unknown as WakeLite[];
}

function supervisorNotices(env: Env): Array<{ id: number; summary: string; ticket_id: number }> {
  return env.hub.db
    .prepare(
      `SELECT id, summary, ticket_id FROM posts
       WHERE kind = 'notice' AND author_kind = 'hub' AND to_json = '["supervisor"]' ORDER BY id`,
    )
    .all() as unknown as Array<{ id: number; summary: string; ticket_id: number }>;
}

function failureNotices(env: Env): Array<{ id: number; summary: string }> {
  return env.hub.db
    .prepare(
      `SELECT id, summary FROM posts
       WHERE kind = 'notice' AND author_kind = 'hub' AND to_json = '["orchestrator","supervisor"]' ORDER BY id`,
    )
    .all() as unknown as Array<{ id: number; summary: string }>;
}

function slotIdOf(env: Env, workNo: WorkNo, phase: 'design' | 'build' | 'accept'): number {
  const row = env.hub.db
    .prepare(
      `SELECT rs.id FROM roster_slots rs JOIN rosters r ON r.id = rs.roster_id JOIN tickets t ON t.id = r.ticket_id
       WHERE t.work_no = ? AND rs.phase = ? ORDER BY r.version DESC LIMIT 1`,
    )
    .get(workNo, phase) as { id: number };
  return row.id;
}

function assigneeIdOfSlot(env: Env, slotId: number): number {
  const row = env.hub.db.prepare('SELECT id FROM assignees WHERE slot_id = ? ORDER BY id DESC LIMIT 1').get(slotId) as {
    id: number;
  };
  return row.id;
}

async function waitEnded(env: Env, launchId: number): Promise<void> {
  await waitUntil(() => {
    const r = env.hub.db.prepare('SELECT ended_at FROM launches WHERE id = ?').get(launchId) as {
      ended_at: string | null;
    };
    return r.ended_at !== null;
  });
}

// 起動中のプロセスを、指定の終了コードで終わらせる（試験用の代役の終了の合図）
async function finishLaunch(env: Env, rec: LaunchedWorkerRecord, code: number): Promise<void> {
  assert.ok(rec.resolveExit !== undefined, '終了の合図を受ける状態ではありません');
  rec.resolveExit({ type: 'exit', code, signal: null });
  await waitEnded(env, rec.launchId);
  await env.hub.jobs.drainJobs();
}

async function deliverDesign(env: Env, workNo: WorkNo): Promise<LaunchedWorkerRecord> {
  const rec = env.launcher.launched[0];
  assert.ok(rec !== undefined);
  const conn = await connectInMemoryMcp(env.hub, rec.token, env.orchToken);
  try {
    await callMcpTool(conn.client, 'claim_contract', { idempotency_key: key(env, 'dclaim') });
    env.launcher.setCloneHead(rec.clonePath, COMMIT_DESIGN_1);
    env.launcher.nextDeliveryMap.set(COMMIT_DESIGN_1, COMMIT_DESIGN_1_DELIV);
    env.git.files.set(`${COMMIT_DESIGN_1_DELIV}:docs/design.md`, '# Design');
    const res = await callMcpTool(conn.client, 'submit_deliverable', {
      idempotency_key: key(env, 'ddeliv'),
      target_commit: COMMIT_DESIGN_1,
      report: { summary: '設計書', refs: [], verification_done: [], not_verified: [], subagents_used: false },
      design: { doc_path: 'docs/design.md' },
    });
    assert.equal(res.outcome, 'accepted');
  } finally {
    await conn.close();
  }
  await env.hub.jobs.drainJobs();
  await waitEnded(env, rec.launchId);
  void workNo;
  return rec;
}

async function requestApproval(env: Env, workNo: WorkNo): Promise<number> {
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
  return ar.hub.request_id;
}

async function approveDesign(env: Env, workNo: WorkNo): Promise<LaunchedWorkerRecord> {
  const requestId = await requestApproval(env, workNo);
  const res = await env.hub.stamps.submitDesignApproval(
    {
      decision: 'approve',
      idempotency_key: key(env, 'stamp'),
      work_no: workNo,
      shown_target: { design_commit: COMMIT_DESIGN_1_DELIV, roster_version: 1, approval_request_id: requestId },
      answers: [],
      post_build_review: false,
      approval_scope: 'until_merge_declaration',
    },
    { session_ref: 'sup-sess-i16' },
  );
  assert.equal(res.outcome, 'accepted');
  await env.hub.jobs.drainJobs();
  const rec = env.launcher.launched[1];
  assert.ok(rec !== undefined, '製造の起動がありません');
  return rec;
}

async function deliverBuild(env: Env): Promise<LaunchedWorkerRecord> {
  const rec = env.launcher.launched[1];
  assert.ok(rec !== undefined);
  const conn = await connectInMemoryMcp(env.hub, rec.token, env.orchToken);
  try {
    await callMcpTool(conn.client, 'claim_contract', { idempotency_key: key(env, 'bclaim') });
    env.launcher.setCloneHead(rec.clonePath, COMMIT_BUILD_1);
    env.launcher.nextDeliveryMap.set(COMMIT_BUILD_1, COMMIT_BUILD_1_DELIV);
    const res = await callMcpTool(conn.client, 'submit_deliverable', {
      idempotency_key: key(env, 'bdeliv'),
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
  } finally {
    await conn.close();
  }
  await env.hub.jobs.drainJobs();
  await waitEnded(env, rec.launchId);
  return rec;
}

async function passVerdict(env: Env): Promise<LaunchedWorkerRecord> {
  const rec = env.launcher.launched[2];
  assert.ok(rec !== undefined, '検収の起動がありません');
  const conn = await connectInMemoryMcp(env.hub, rec.token, env.orchToken);
  try {
    await callMcpTool(conn.client, 'claim_contract', { idempotency_key: key(env, 'aclaim') });
    const res = await callMcpTool(conn.client, 'submit_verdict', {
      idempotency_key: key(env, 'verdict'),
      verdict: 'pass',
      target_commit: COMMIT_BUILD_1_DELIV,
      summary: '合格',
    });
    assert.equal(res.outcome, 'accepted');
  } finally {
    await conn.close();
  }
  await env.hub.jobs.drainJobs();
  await waitEnded(env, rec.launchId);
  return rec;
}

async function orchPost(
  env: Env,
  workNo: WorkNo,
  body: { kind: string; to?: string[]; summary: string; reply_to_post_id?: number },
) {
  return await callMcpTool<{ post_id: number; thread_seq: number }>(env.orch.client, 'post_message', {
    idempotency_key: key(env, 'msg'),
    work_no: workNo,
    ...body,
  });
}

async function waitCall(env: Env, after?: number, workNo?: WorkNo) {
  const res = await callMcpTool<WaitForEventHubOutput>(env.orch.client, 'wait_for_event', {
    ...(after !== undefined ? { after_event_id: after } : {}),
    ...(workNo !== undefined ? { work_no: workNo } : {}),
  });
  if (res.outcome === 'rejected') throw new Error(`wait_for_event が拒否されました: ${res.rejection.condition}`);
  if (res.outcome !== 'unchanged' && res.outcome !== 'accepted') throw new Error('unexpected');
  return res;
}

function maxPostId(env: Env): number {
  return (env.hub.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM posts').get() as { m: number }).m;
}

// 担当の名義で、質問の投稿を台帳へ直接足す（担当の起動を使わずに、回答のない質問を作る）
function seedAssigneeQuestion(env: Env, workNo: WorkNo, slotId: number, to: string[] = ['orchestrator']): number {
  const ticket = ticketOf(env, workNo);
  const asg = assigneeIdOfSlot(env, slotId);
  const { postId } = insertPost(env.hub.db, {
    ticketId: ticket.id,
    kind: 'question',
    authorKind: 'assignee',
    authorRef: String(asg),
    to: to as never,
    summary: '試験用の質問',
    refs: [],
    at: env.clock.now(),
  });
  return postId;
}

// 判子の画面の API を呼ぶ最小の道具（A-17 用）
function httpCall(
  port: number,
  method: string,
  urlPath: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string; setCookie: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const sc = res.headers['set-cookie'];
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
          setCookie: Array.isArray(sc) ? sc[0] : sc,
        });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe('Issue 16 A-01〜A-04: wait_for_event', () => {
  it('A-01: 呼出し中に投稿を1件記録すると、待つ長さを待たずに、その投稿の event_id を含む応答が返る', async () => {
    const env = await makeEnv({ config: { wait_for_event_timeout_ms: 8000 } });
    try {
      const workNo = await openTicket(env);
      const after = maxPostId(env);
      const started = Date.now();
      const waiting = waitCall(env, after);
      await sleep(80);
      const post = await orchPost(env, workNo, { kind: 'order', summary: '合図の試験' });
      assert.equal(post.outcome, 'accepted');
      const res = await waiting;
      assert.ok(Date.now() - started < 4000, '待つ長さを待たずに返ること');
      assert.equal(res.hub?.timed_out, false);
      const ids = res.hub?.events.map((e) => e.event_id) ?? [];
      assert.ok(post.outcome === 'accepted' && ids.includes(post.hub.post_id));
    } finally {
      await closeEnv(env);
    }
  });

  it('A-02: 出来事がないとき、設定値の後に events: []、timed_out: true、last_event_id = after_event_id を返す', async () => {
    const env = await makeEnv({ config: { wait_for_event_timeout_ms: 400 } });
    try {
      await openTicket(env);
      const after = maxPostId(env);
      const started = Date.now();
      const res = await waitCall(env, after);
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= 400 && elapsed < 1400, `経過=${elapsed}ms`);
      assert.deepEqual(res.hub?.events, []);
      assert.equal(res.hub?.timed_out, true);
      assert.equal(res.hub?.last_event_id, after);
    } finally {
      await closeEnv(env);
    }
  });

  it('A-02b: 0件の応答では deliveredUpTo を進めない（after_event_id を大きく渡しても、後追いの通知は消えない）', async () => {
    const env = await makeEnv({ config: { wait_for_event_timeout_ms: 100 } });
    try {
      await openTicket(env);
      const before = env.hub.ctx.events.deliveredUpTo;
      const res = await waitCall(env, maxPostId(env) + 1000);
      assert.equal(res.hub?.timed_out, true);
      assert.equal(env.hub.ctx.events.deliveredUpTo, before);
      // 返した投稿があるときは、その最大 id まで進む
      const first = await waitCall(env, 0);
      const ids = first.hub?.events.map((e) => e.event_id) ?? [];
      assert.ok(ids.length > 0);
      assert.equal(env.hub.ctx.events.deliveredUpTo, Math.max(...ids));
    } finally {
      await closeEnv(env);
    }
  });

  it('A-03: 2回の呼出しの間の投稿が、次の呼出しで、欠けず重ならずに返る', async () => {
    const env = await makeEnv({ config: { wait_for_event_timeout_ms: 100 } });
    try {
      const workNo = await openTicket(env);
      const first = await waitCall(env, maxPostId(env));
      assert.equal(first.hub?.timed_out, true);
      const p1 = await orchPost(env, workNo, { kind: 'order', summary: '1件目' });
      const p2 = await orchPost(env, workNo, { kind: 'order', summary: '2件目' });
      assert.ok(p1.outcome === 'accepted' && p2.outcome === 'accepted');
      const second = await waitCall(env, first.hub?.last_event_id);
      const ids = second.hub?.events.map((e) => e.event_id) ?? [];
      assert.deepEqual(ids, [p1.hub?.post_id, p2.hub?.post_id]);
      const third = await waitCall(env, second.hub?.last_event_id);
      assert.deepEqual(third.hub?.events, []);
      // 要約は外部のデータの側に入る
      const ext = second.external.map((e) => e.untrusted_text);
      assert.ok(ext.includes('1件目') && ext.includes('2件目'));
    } finally {
      await closeEnv(env);
    }
  });

  it('A-03b: 120件のとき、50件・50件・20件に分かれ、合わせて欠けず重ならない', async () => {
    const env = await makeEnv({ config: { wait_for_event_timeout_ms: 100 } });
    try {
      const workNo = await openTicket(env);
      const ticket = ticketOf(env, workNo);
      const have = (env.hub.db.prepare('SELECT COUNT(*) AS n FROM posts').get() as { n: number }).n;
      for (let i = have; i < 120; i++) {
        insertPost(env.hub.db, {
          ticketId: ticket.id,
          kind: 'notice',
          authorKind: 'hub',
          authorRef: 'hub',
          to: ['orchestrator'],
          summary: `埋め草 ${i}`,
          refs: [],
          at: env.clock.now(),
        });
      }
      const sizes: number[] = [];
      const flags: boolean[] = [];
      const all: number[] = [];
      let after = 0;
      for (let i = 0; i < 3; i++) {
        const res = await waitCall(env, after);
        const events = res.hub?.events ?? [];
        sizes.push(events.length);
        flags.push(res.hub?.has_more ?? false);
        all.push(...events.map((e) => e.event_id));
        assert.equal(res.hub?.last_event_id, events[events.length - 1]?.event_id);
        after = res.hub?.last_event_id ?? after;
      }
      assert.deepEqual(sizes, [50, 50, 20]);
      assert.deepEqual(flags, [true, true, false]);
      assert.equal(all.length, 120);
      assert.equal(new Set(all).size, 120);
    } finally {
      await closeEnv(env);
    }
  });

  it('A-04: 担当の識別子で wait_for_event を呼ぶと forbidden／role_forbidden で拒否される', async () => {
    const env = await makeEnv();
    try {
      await openTicket(env).then((w) => proposeRoster(env, w));
      const rec = env.launcher.launched[0];
      assert.ok(rec !== undefined);
      const conn = await connectInMemoryMcp(env.hub, rec.token, env.orchToken);
      try {
        const res = await callMcpTool(conn.client, 'wait_for_event', {});
        assert.equal(res.outcome, 'rejected');
        if (res.outcome === 'rejected') {
          assert.equal(res.rejection.category, 'forbidden');
          assert.equal(res.rejection.condition, 'role_forbidden');
        }
      } finally {
        await conn.close();
      }
    } finally {
      await closeEnv(env);
    }
  });
});

describe('Issue 16 A-05〜A-06: 監督への通知（統括が待っていないとき）', () => {
  it('A-05: 60秒以内に判子待ちへ遷移し、統括が受け取れば追加の通知は0件。61秒後なら、すぐ1件', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      const first = await waitCall(env, 0);
      env.clock.advanceMs(30_000);
      await requestApproval(env, workNo);
      assert.equal(ticketOf(env, workNo).state, 'awaiting_design_approval');
      assert.equal(supervisorNotices(env).length, 0);
      assert.equal(env.hub.ctx.events.pendingCount, 1);
      const transitionPostId = maxPostId(env);
      const second = await waitCall(env, first.hub?.last_event_id);
      assert.ok(
        (second.hub?.events ?? []).some((e) => e.event_id === transitionPostId),
        '判子待ちへの遷移の投稿そのものを受け取ること',
      );
      assert.ok(env.hub.ctx.events.deliveredUpTo >= transitionPostId, '届いた投稿の id まで記録されること');
      env.clock.advanceMs(120_000);
      env.hub.ctx.events.flushPending();
      assert.equal(supervisorNotices(env).length, 0, '統括が受け取ったので、通知は足さない');
    } finally {
      await closeEnv(env);
    }

    const env2 = await makeEnv();
    try {
      const workNo = await openTicket(env2);
      await proposeRoster(env2, workNo);
      await deliverDesign(env2, workNo);
      await waitCall(env2, 0);
      env2.clock.advanceMs(61_000);
      await requestApproval(env2, workNo);
      assert.equal(supervisorNotices(env2).length, 1, '受付から61秒後の遷移は、すぐ1件');
      assert.match(supervisorNotices(env2)[0]?.summary ?? '', /統括が受け取っていないため監督へ知らせます/);
    } finally {
      await closeEnv(env2);
    }
  });

  it('A-05b: 30秒後に判子待ちへ遷移し、統括が呼ばれないまま期限を過ぎると1件。期限の前は0件', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      await waitCall(env, 0);
      env.clock.advanceMs(30_000);
      await requestApproval(env, workNo);
      env.clock.advanceMs(59_000);
      env.hub.ctx.events.flushPending();
      assert.equal(supervisorNotices(env).length, 0, '期限の前は0件');
      env.clock.advanceMs(2_000);
      env.hub.ctx.events.flushPending();
      assert.equal(supervisorNotices(env).length, 1, '期限の後は1件');
      env.hub.ctx.events.flushPending();
      assert.equal(supervisorNotices(env).length, 1, '二重には出さない');
    } finally {
      await closeEnv(env);
    }
  });

  it('A-06: 統括が待っていないとき、納品の受理と判定の受理では、監督への追加の通知は0件', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      await approveDesign(env, workNo);
      const before = supervisorNotices(env).length;
      assert.equal(before, 1, '判子待ちへの遷移（待っていないので1件）だけ');
      await deliverBuild(env);
      await env.hub.jobs.drainJobs();
      await passVerdict(env);
      assert.equal(supervisorNotices(env).length, before);
    } finally {
      await closeEnv(env);
    }
  });
});

describe('Issue 16 A-07〜A-10b: 質問での担当の起動（回答のためだけの起動）', () => {
  async function deliveredDesignEnv(config?: Partial<HubConfig>) {
    const env = await makeEnv(config === undefined ? {} : { config });
    const workNo = await openTicket(env);
    await proposeRoster(env, workNo);
    await deliverDesign(env, workNo);
    return { env, workNo };
  }

  it('A-07: 納品済みの設計担当への質問で、reserved の行ができ、起動の後に launched・answer の起動記録を指す', async () => {
    const { env, workNo } = await deliveredDesignEnv();
    try {
      const orig = env.hub.jobs.scheduleLaunch.bind(env.hub.jobs);
      env.hub.jobs.scheduleLaunch = (r) => orig(r, false);
      const q = await orchPost(env, workNo, { kind: 'question', to: ['design'], summary: '設計の要点を1文で' });
      assert.equal(q.outcome, 'accepted');
      let rows = wakeRows(env);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.status, 'reserved');
      assert.equal(rows[0]?.launch_id, null);
      await env.hub.jobs.drainJobs();
      rows = wakeRows(env);
      assert.equal(rows[0]?.status, 'launched');
      const launches = launchRows(env);
      assert.equal(launches.length, 2);
      const l = launches.find((x) => x.id === rows[0]?.launch_id);
      assert.ok(l !== undefined);
      assert.equal(l.purpose, 'answer');
      assert.equal(l.slot_id, slotIdOf(env, workNo, 'design'));
      assert.equal(l.generation, (launches[0]?.generation ?? 0) + 1);
    } finally {
      await closeEnv(env);
    }
  });

  it('A-08: 回答の起動の識別子は get_board と answer の post_message だけが通り、ほかは answer_only_launch で拒否される', async () => {
    const { env, workNo } = await deliveredDesignEnv();
    try {
      await orchPost(env, workNo, { kind: 'question', to: ['design'], summary: '要点は' });
      await env.hub.jobs.drainJobs();
      const rec = env.launcher.launched[1];
      assert.ok(rec !== undefined);
      const conn = await connectInMemoryMcp(env.hub, rec.token, env.orchToken);
      try {
        const tools = await conn.client.request({ method: 'tools/list', params: {} }, ListToolsResultSchema);
        assert.deepEqual(tools.tools.map((t) => t.name).sort(), ['get_board', 'post_message']);

        const board = await callMcpTool(conn.client, 'get_board', { scope: 'thread' });
        assert.equal(board.outcome, 'unchanged');

        const bad1 = await callMcpTool(conn.client, 'submit_deliverable', {
          idempotency_key: key(env, 'bad'),
          target_commit: COMMIT_DESIGN_1,
          report: { summary: 's', refs: [], verification_done: [], not_verified: [], subagents_used: false },
          design: { doc_path: 'docs/design.md' },
        });
        const bad2 = await callMcpTool(conn.client, 'claim_contract', { idempotency_key: key(env, 'bad') });
        const bad3 = await callMcpTool(conn.client, 'post_message', {
          idempotency_key: key(env, 'bad'),
          kind: 'question',
          to: ['orchestrator'],
          summary: '質問',
        });
        for (const bad of [bad1, bad2, bad3]) {
          assert.equal(bad.outcome, 'rejected');
          if (bad.outcome === 'rejected') {
            assert.equal(bad.rejection.category, 'forbidden');
            assert.equal(bad.rejection.condition, 'answer_only_launch');
          }
        }
        const ok = await callMcpTool(conn.client, 'post_message', {
          idempotency_key: key(env, 'okay'),
          kind: 'answer',
          to: ['orchestrator'],
          summary: '回答です',
        });
        assert.equal(ok.outcome, 'accepted');
      } finally {
        await conn.close();
      }
      const logs = env.hub.db
        .prepare(
          "SELECT operation, detail FROM operation_log WHERE result = 'rejected' AND detail LIKE '%answer_only_launch%'",
        )
        .all() as Array<{ operation: string }>;
      const ops = logs.map((x) => x.operation);
      assert.ok(ops.includes('submit_deliverable') && ops.includes('claim_contract'));
      assert.ok(ops.includes('post_message'), '種類 question の post_message の拒否も operation_log に残ること');
    } finally {
      await closeEnv(env);
    }
  });

  it('A-09: 検収の枠の回答の起動の識別子で、submit_verdict が answer_only_launch で拒否される', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      await approveDesign(env, workNo);
      await deliverBuild(env);
      await env.hub.jobs.drainJobs();
      await passVerdict(env);
      await orchPost(env, workNo, { kind: 'question', to: ['accept'], summary: '合格の理由は' });
      await env.hub.jobs.drainJobs();
      const rec = env.launcher.launched[3];
      assert.ok(rec !== undefined, '検収の回答の起動がありません');
      const launch = launchRows(env).find((l) => l.id === rec.launchId);
      assert.equal(launch?.purpose, 'answer');
      const conn = await connectInMemoryMcp(env.hub, rec.token, env.orchToken);
      try {
        const res = await callMcpTool(conn.client, 'submit_verdict', {
          idempotency_key: key(env, 'verd'),
          verdict: 'pass',
          target_commit: COMMIT_BUILD_1_DELIV,
          summary: '再判定',
        });
        assert.equal(res.outcome, 'rejected');
        if (res.outcome === 'rejected') {
          assert.equal(res.rejection.category, 'forbidden');
          assert.equal(res.rejection.condition, 'answer_only_launch');
        }
      } finally {
        await conn.close();
      }
    } finally {
      await closeEnv(env);
    }
  });

  it('A-10: 回答の起動の brief.json に、purpose・questions・deliveries があり、質問の要約は external にだけある', async () => {
    const { env, workNo } = await deliveredDesignEnv();
    try {
      const q = await orchPost(env, workNo, { kind: 'question', to: ['design'], summary: '秘密の質問本文XYZ' });
      assert.ok(q.outcome === 'accepted');
      await env.hub.jobs.drainJobs();
      const brief = env.launcher.writtenFiles
        .filter((f) => f.target.kind === 'launch_dir' && f.target.rel_path === 'brief.json')
        .map(
          (f) => JSON.parse(f.content) as { hub: Record<string, unknown>; external: Array<{ untrusted_text: string }> },
        )
        .at(-1);
      assert.ok(brief !== undefined);
      assert.equal(brief.hub.purpose, 'answer');
      const questions = brief.hub.questions as Array<{ post_id: number; thread_seq: number }>;
      assert.deepEqual(questions, [{ post_id: q.hub.post_id, thread_seq: q.hub.thread_seq }]);
      const deliveries = brief.hub.deliveries as Array<{ delivery_commit: string }>;
      assert.ok(deliveries.some((d) => d.delivery_commit === COMMIT_DESIGN_1_DELIV));
      assert.ok(!JSON.stringify(brief.hub).includes('秘密の質問本文XYZ'));
      assert.ok(brief.external.some((e) => e.untrusted_text === '秘密の質問本文XYZ'));
    } finally {
      await closeEnv(env);
    }
  });

  it('A-10b: 回答先の決め方（reply_to_post_id の指定・補い・拒否）と、起こす枠', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      await approveDesign(env, workNo);
      const designSlot = slotIdOf(env, workNo, 'design');
      const buildSlot = slotIdOf(env, workNo, 'build');
      const qDesign = seedAssigneeQuestion(env, workNo, designSlot);
      const qBuild = seedAssigneeQuestion(env, workNo, buildSlot);

      // 回答のない質問が2件で、回答先なし → 拒否され、記録されない
      const countBefore = maxPostId(env);
      const noTarget = await orchPost(env, workNo, { kind: 'answer', summary: '回答' });
      assert.equal(noTarget.outcome, 'rejected');
      if (noTarget.outcome === 'rejected') {
        assert.equal(noTarget.rejection.category, 'invalid_input');
        assert.equal(noTarget.rejection.condition, 'reply_to_required');
      }
      assert.equal(maxPostId(env), countBefore);

      // 製造担当の質問へ回答 → 製造の枠だけに行ができる
      const ans1 = await orchPost(env, workNo, { kind: 'answer', summary: '製造への回答', reply_to_post_id: qBuild });
      assert.equal(ans1.outcome, 'accepted');
      let rows = wakeRows(env);
      assert.deepEqual(
        rows.map((r) => r.slot_id),
        [buildSlot],
      );
      assert.equal(rows[0]?.cause, 'answer');

      // 回答のない質問が1件（設計担当の質問）になったので、回答先なしでも補われ、設計の枠だけを起こす
      const ans2 = await orchPost(env, workNo, { kind: 'answer', summary: '設計への回答' });
      assert.equal(ans2.outcome, 'accepted');
      const replyTo = env.hub.db
        .prepare('SELECT reply_to_post_id FROM posts WHERE id = ?')
        .get(ans2.outcome === 'accepted' ? ans2.hub.post_id : 0) as { reply_to_post_id: number | null };
      assert.equal(replyTo.reply_to_post_id, qDesign);
      rows = wakeRows(env);
      assert.deepEqual(
        rows.map((r) => r.slot_id),
        [buildSlot, designSlot],
      );

      // 別のチケットの質問を回答先にすると拒否される
      const other = await openTicket(env, '別のチケット');
      const otherTicket = ticketOf(env, other);
      const { postId: otherQ } = insertPost(env.hub.db, {
        ticketId: otherTicket.id,
        kind: 'question',
        authorKind: 'orchestrator',
        authorRef: 'orchestrator',
        to: [],
        summary: '別の質問',
        refs: [],
        at: env.clock.now(),
      });
      const cross = await orchPost(env, workNo, { kind: 'answer', summary: '取り違え', reply_to_post_id: otherQ });
      assert.equal(cross.outcome, 'rejected');
      if (cross.outcome === 'rejected') {
        assert.equal(cross.rejection.category, 'invalid_input');
        assert.equal(cross.rejection.condition, 'invalid_reply_to');
      }
      // 回答でない投稿に回答先があれば拒否される
      const notAnswer = await orchPost(env, workNo, { kind: 'order', summary: '指示', reply_to_post_id: qBuild });
      assert.equal(notAnswer.outcome, 'rejected');
      if (notAnswer.outcome === 'rejected') {
        assert.equal(notAnswer.rejection.condition, 'reply_to_not_allowed');
      }
    } finally {
      await closeEnv(env);
    }
  });
});

describe('Issue 16 A-11〜A-15b: 担当の終了の見分けと一時停止', () => {
  it('A-11: 回答の起動が終了コード0で終わると waiting になり、状態は変わらず、一時停止も障害の通知もない', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      const stateBefore = ticketOf(env, workNo).state;
      await orchPost(env, workNo, { kind: 'question', to: ['design'], summary: '質問' });
      await env.hub.jobs.drainJobs();
      const rec = env.launcher.launched[1];
      assert.ok(rec !== undefined);
      const failuresBefore = failureNotices(env).length;
      await finishLaunch(env, rec, 0);
      const l = launchRows(env).find((x) => x.id === rec.launchId);
      assert.equal(l?.end_reason, 'waiting');
      assert.equal(ticketOf(env, workNo).state, stateBefore);
      assert.equal(failureNotices(env).length, failuresBefore);
      const pauses = env.hub.db.prepare('SELECT COUNT(*) AS n FROM transitions WHERE transition_no = 20').get() as {
        n: number;
      };
      assert.equal(pauses.n, 0);
    } finally {
      await closeEnv(env);
    }
  });

  it('A-12: 製造中の起動が、納品せず、質問もなく、終了コード0で終わると、exited のまま一時停止（cli_failure）になる', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      const rec = await approveDesign(env, workNo);
      await finishLaunch(env, rec, 0);
      const l = launchRows(env).find((x) => x.id === rec.launchId);
      assert.equal(l?.end_reason, 'exited');
      const t = ticketOf(env, workNo);
      assert.equal(t.state, 'paused');
      assert.deepEqual(JSON.parse(t.pause_reasons_json), ['cli_failure']);
      assert.equal(t.paused_from_state, 'building');
      const trs = env.hub.db
        .prepare('SELECT COUNT(*) AS n FROM transitions WHERE ticket_id = ? AND transition_no = 20')
        .get(t.id) as { n: number };
      assert.equal(trs.n, 1);
      const notices = failureNotices(env).filter((n) => n.summary.includes('一時停止しました'));
      assert.equal(notices.length, 1);
    } finally {
      await closeEnv(env);
    }
  });

  it('A-13: 宛先 orchestrator の質問を出して終わった起動は、waiting で一時停止にならない。待っていなければ監督へ1件', async () => {
    for (const orchestratorWaiting of [true, false]) {
      const env = await makeEnv();
      try {
        const workNo = await openTicket(env);
        await proposeRoster(env, workNo);
        await deliverDesign(env, workNo);
        const rec = await approveDesign(env, workNo);
        const noticesBefore = supervisorNotices(env).length;
        if (orchestratorWaiting) {
          await waitCall(env, maxPostId(env));
        }
        // 待っていない場合は、統括が一度も wait_for_event を呼んでいない状態のまま進める
        const conn = await connectInMemoryMcp(env.hub, rec.token, env.orchToken);
        try {
          const q = await callMcpTool(conn.client, 'post_message', {
            idempotency_key: key(env, 'quest'),
            kind: 'question',
            to: ['orchestrator'],
            summary: '確認したいことがあります',
          });
          assert.equal(q.outcome, 'accepted', JSON.stringify(q));
        } finally {
          await conn.close();
        }
        if (orchestratorWaiting) {
          await waitCall(env, maxPostId(env));
        }
        await finishLaunch(env, rec, 0);
        const l = launchRows(env).find((x) => x.id === rec.launchId);
        assert.equal(l?.end_reason, 'waiting');
        assert.equal(ticketOf(env, workNo).state, 'building');
        const added = supervisorNotices(env).length - noticesBefore;
        assert.equal(added, orchestratorWaiting ? 0 : 1);
      } finally {
        await closeEnv(env);
      }
    }
  });

  it('A-14: 製造中の起動が、納品せず、終了コード1で終わると、一時停止（cli_failure）になり、障害の通知が1件', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      const rec = await approveDesign(env, workNo);
      await finishLaunch(env, rec, 1);
      const t = ticketOf(env, workNo);
      assert.equal(t.state, 'paused');
      assert.deepEqual(JSON.parse(t.pause_reasons_json), ['cli_failure']);
      assert.equal(failureNotices(env).filter((n) => n.summary.includes('一時停止しました')).length, 1);
    } finally {
      await closeEnv(env);
    }
  });

  it('A-14b: answer の起動が終了コード1で終わると、exited のまま一時停止（cli_failure）になり、障害の通知が1件', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      await orchPost(env, workNo, { kind: 'question', to: ['design'], summary: '質問' });
      await env.hub.jobs.drainJobs();
      const rec = env.launcher.launched[1];
      assert.ok(rec !== undefined);
      await finishLaunch(env, rec, 1);
      const l = launchRows(env).find((x) => x.id === rec.launchId);
      assert.equal(l?.end_reason, 'exited');
      const t = ticketOf(env, workNo);
      assert.equal(t.state, 'paused');
      assert.deepEqual(JSON.parse(t.pause_reasons_json), ['cli_failure']);
      assert.equal(failureNotices(env).filter((n) => n.summary.includes('一時停止しました')).length, 1);
    } finally {
      await closeEnv(env);
    }
  });

  it('A-14c: 設計の起動が納品を受理された後に終わっても、一時停止にならない', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      const rec = await deliverDesign(env, workNo);
      const l = launchRows(env).find((x) => x.id === rec.launchId);
      assert.equal(l?.revoke_reason, 'delivered');
      assert.notEqual(ticketOf(env, workNo).state, 'paused');
      assert.equal(failureNotices(env).filter((n) => n.summary.includes('一時停止しました')).length, 0);
    } finally {
      await closeEnv(env);
    }
  });

  it('A-14d: 期限切れ・起動の失敗は障害として一時停止になり、その枠の pending の行は superseded（failure_pause）になる', async () => {
    // 期限切れ
    const env = await makeEnv({ config: { launch_timeout_ms: 700 } });
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      const rec = await approveDesign(env, workNo);
      await orchPost(env, workNo, { kind: 'order', to: ['build'], summary: '製造への連絡' });
      assert.equal(wakeRows(env)[0]?.status, 'pending');
      const launchesBefore = launchRows(env).length;
      await waitEnded(env, rec.launchId);
      await waitUntil(() => ticketOf(env, workNo).state === 'paused');
      const l = launchRows(env).find((x) => x.id === rec.launchId);
      assert.equal(l?.end_reason, 'timeout');
      assert.deepEqual(JSON.parse(ticketOf(env, workNo).pause_reasons_json), ['cli_failure']);
      assert.equal(failureNotices(env).filter((n) => n.summary.includes('一時停止しました')).length, 1);
      assert.equal(wakeRows(env)[0]?.status, 'superseded');
      assert.equal(wakeRows(env)[0]?.close_reason, 'failure_pause');
      assert.equal(launchRows(env).length, launchesBefore);
    } finally {
      await closeEnv(env);
    }

    // 起動の失敗
    const env2 = await makeEnv();
    try {
      const workNo = await openTicket(env2);
      await proposeRoster(env2, workNo);
      await deliverDesign(env2, workNo);
      env2.launcher.launchCli = async () => ({ ok: false, error: { code: 'internal', message: '試験用の失敗' } });
      await approveDesign(env2, workNo).catch(() => undefined);
      await env2.hub.jobs.drainJobs();
      await waitUntil(() => ticketOf(env2, workNo).state === 'paused');
      const failed = launchRows(env2).filter((x) => x.end_reason === 'launch_failed');
      assert.equal(failed.length, 1);
      assert.deepEqual(JSON.parse(ticketOf(env2, workNo).pause_reasons_json), ['cli_failure']);
      const startNotices = failureNotices(env2).filter((n) => n.summary.includes('に失敗しました'));
      assert.equal(startNotices.length, 1, '起動の失敗の通知は1件だけ');
      assert.equal(failureNotices(env2).filter((n) => n.summary.includes('一時停止しました')).length, 0);
    } finally {
      await closeEnv(env2);
    }
  });

  it('A-14e: 取消しなどで止められた起動（killed）は、判定の通知を出さず、pending の行は superseded になる', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      const rec = await approveDesign(env, workNo);
      await orchPost(env, workNo, { kind: 'order', to: ['build'], summary: '製造への連絡' });
      assert.equal(wakeRows(env)[0]?.status, 'pending');
      const launchesBefore = launchRows(env).length;
      const failuresBefore = failureNotices(env).length;
      // 取消し・一時停止の経路はハブにまだないので、ハブが止める経路（同じ killLaunch）を 'killed' で呼ぶ
      await env.hub.jobs.killLaunch(rec.launchId, 'killed');
      await waitEnded(env, rec.launchId);
      await env.hub.jobs.drainJobs();
      const l = launchRows(env).find((x) => x.id === rec.launchId);
      assert.equal(l?.end_reason, 'killed');
      assert.equal(ticketOf(env, workNo).state, 'building');
      assert.equal(failureNotices(env).length, failuresBefore);
      assert.equal(wakeRows(env)[0]?.status, 'superseded');
      assert.equal(launchRows(env).length, launchesBefore);
    } finally {
      await closeEnv(env);
    }
  });

  it('A-15: 起動中に届いた回答は pending で持ち、終了後に障害にせず、work の起動が reserved を経て launched になる', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      const rec = await approveDesign(env, workNo);
      const buildSlot = slotIdOf(env, workNo, 'build');
      const q = seedAssigneeQuestion(env, workNo, buildSlot);
      const launchesBefore = launchRows(env).length;
      const ans = await orchPost(env, workNo, { kind: 'answer', summary: '回答です', reply_to_post_id: q });
      assert.equal(ans.outcome, 'accepted');
      await env.hub.jobs.drainJobs();
      assert.equal(wakeRows(env)[0]?.status, 'pending');
      assert.equal(launchRows(env).length, launchesBefore, '起動中は起動が増えない');
      // 予約を積む瞬間の行の状態を控える（reserved を経たことの確認）
      const statusAtReserve: string[] = [];
      const origSchedule = env.hub.jobs.scheduleLaunch.bind(env.hub.jobs);
      env.hub.jobs.scheduleLaunch = (r, autoStart) => {
        for (const id of r.wakeRequestIds ?? []) {
          statusAtReserve.push(wakeRows(env).find((w) => w.id === id)?.status ?? 'none');
        }
        origSchedule(r, autoStart);
      };
      await finishLaunch(env, rec, 0);
      assert.notEqual(ticketOf(env, workNo).state, 'paused');
      assert.equal(failureNotices(env).filter((n) => n.summary.includes('一時停止しました')).length, 0);
      await waitUntil(() => launchRows(env).length === launchesBefore + 1);
      await env.hub.jobs.drainJobs();
      const row = wakeRows(env)[0];
      assert.equal(row?.status, 'launched');
      assert.deepEqual(statusAtReserve, ['reserved'], '予約の時点で reserved だったこと');
      const next = launchRows(env).find((x) => x.id === row?.launch_id);
      assert.equal(next?.purpose, 'work');
    } finally {
      await closeEnv(env);
    }
  });

  it('A-15b: 起動記録を作る前に止まった予約の行は superseded（launch_id なし）。ハブの再起動で pending・reserved はすべて superseded', async () => {
    const dbDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-i16-db-'));
    const dbPath = path.join(dbDir, 'ledger.db');
    const env = await makeEnv({ dbPath });
    let workNo: WorkNo;
    try {
      workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      // 作業クローンの用意を失敗させる
      env.launcher.createClone = async () => ({ ok: false, error: { code: 'internal', message: '試験用の失敗' } });
      await orchPost(env, workNo, { kind: 'question', to: ['design'], summary: '質問1' });
      await env.hub.jobs.drainJobs();
      const first = wakeRows(env)[0];
      assert.equal(first?.status, 'superseded');
      assert.equal(first?.launch_id, null);

      // 予約中と待機中の行を作る
      const orig = env.hub.jobs.scheduleLaunch.bind(env.hub.jobs);
      env.hub.jobs.scheduleLaunch = (r) => orig(r, false);
      await orchPost(env, workNo, { kind: 'question', to: ['design'], summary: '質問2' });
      assert.equal(wakeRows(env)[1]?.status, 'reserved');
      env.hub.db
        .prepare(
          "INSERT INTO wake_requests (ticket_id, slot_id, cause, post_id, status, created_at) SELECT ticket_id, slot_id, 'mention', post_id, 'pending', created_at FROM wake_requests WHERE id = 2",
        )
        .run();
    } finally {
      await env.orch.close();
      await env.hub.close();
    }
    try {
      const env2 = await makeEnv({ dbPath });
      try {
        const rows = wakeRows(env2);
        assert.equal(rows.length, 3);
        for (const r of rows.slice(1)) {
          assert.equal(r.status, 'superseded');
          assert.equal(r.close_reason, 'hub_restart');
        }
      } finally {
        await closeEnv(env2);
      }
    } finally {
      rmSync(env.tmpDir, { recursive: true, force: true });
      rmSync(dbDir, { recursive: true, force: true });
    }
  });
});

describe('Issue 16 A-16〜A-20: 起こせない相手と回数の歯止め', () => {
  it('A-16: 在任していない枠、一時停止のチケットへの宛先付きの投稿は、起動せず、監督への通知が1件（一時停止は undeliverable の行も1行）', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      // 製造の枠にはまだ起動記録がない
      const before = supervisorNotices(env).length;
      await orchPost(env, workNo, { kind: 'order', to: ['build'], summary: '製造へ' });
      assert.equal(supervisorNotices(env).length - before, 1);
      assert.equal(wakeRows(env).length, 0);
      assert.equal(env.launcher.launched.length, 1);

      // 一時停止のチケット
      const rec = await approveDesign(env, workNo);
      await finishLaunch(env, rec, 1);
      assert.equal(ticketOf(env, workNo).state, 'paused');
      const before2 = supervisorNotices(env).length;
      await orchPost(env, workNo, { kind: 'order', to: ['design'], summary: '設計へ' });
      assert.equal(supervisorNotices(env).length - before2, 1);
      const rows = wakeRows(env);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.status, 'undeliverable');
      assert.equal(env.launcher.launched.length, 2);
    } finally {
      await closeEnv(env);
    }
  });

  it('A-17: 同じ枠へ60分の中で6回投稿すると、6回目は rate_limited。起動は予約されず、監督へ1件通知され、掲示板の API に出る', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      const launchesBefore = launchRows(env).length;
      const posts: Array<{ post_id: number; thread_seq: number }> = [];
      for (let i = 0; i < 6; i++) {
        const noticesBefore = supervisorNotices(env).length;
        const r = await orchPost(env, workNo, { kind: 'question', to: ['design'], summary: `質問${i + 1}` });
        assert.equal(r.outcome, 'accepted');
        if (r.outcome === 'accepted') posts.push(r.hub);
        if (i < 5) {
          assert.equal(supervisorNotices(env).length, noticesBefore);
          await sleep(10);
        }
      }
      const rows = wakeRows(env);
      assert.equal(rows.length, 6);
      for (const r of rows.slice(0, 5)) {
        assert.ok(['pending', 'reserved', 'launched'].includes(r.status), r.status);
      }
      assert.equal(rows[5]?.status, 'rate_limited');
      await env.hub.jobs.drainJobs();
      assert.equal(launchRows(env).length, launchesBefore + 1, '起動中の枠なので、増えるのは1件だけ');
      const notices = supervisorNotices(env);
      assert.equal(notices.length, 1);
      assert.match(notices[0]?.summary ?? '', new RegExp(`投稿 #${posts[5]?.thread_seq}`));

      const board = (await env.hub.stamps.getBoard(workNo, { limit: 200 })) as { outcome: string; hub?: BoardOutput };
      assert.equal(board.outcome, 'unchanged');
      const hit = board.hub?.posts.filter(
        (p) => p.kind === 'notice' && p.author_kind === 'hub' && p.to.length === 1 && p.to[0] === 'supervisor',
      );
      assert.equal(hit?.length, 1);

      // 判子の画面の API（GET /api/tickets/:work_no/board）の応答にも含まれる
      const passphrase = 'i16-passphrase';
      const ui = await startStampUi({ port: 0, passphrase, stampService: env.hub.stamps });
      try {
        const base = { port: ui.port, headers: { Host: `127.0.0.1:${ui.port}` } };
        const login = await httpCall(
          base.port,
          'POST',
          '/api/login',
          {
            ...base.headers,
            Origin: ui.origin,
            'Content-Type': 'application/json; charset=utf-8',
          },
          JSON.stringify({ passphrase }),
        );
        assert.equal(login.status, 200);
        const cookie = (login.setCookie ?? '').split(';')[0] ?? '';
        const res = await httpCall(base.port, 'GET', `/api/tickets/${workNo}/board?limit=200`, {
          ...base.headers,
          Cookie: cookie,
        });
        assert.equal(res.status, 200);
        const body = JSON.parse(res.body) as { hub: BoardOutput };
        const viaHttp = body.hub.posts.filter(
          (p) => p.kind === 'notice' && p.author_kind === 'hub' && p.to.length === 1 && p.to[0] === 'supervisor',
        );
        assert.equal(viaHttp.length, 1, 'HTTP の応答に、監督宛ての通知が1件含まれる');
      } finally {
        await ui.close();
      }
    } finally {
      await closeEnv(env);
    }
  });

  it('A-18: 上限の後に61分進めても rate_limited のまま起動は増えず、その後の新しい投稿では予約される', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      for (let i = 0; i < 6; i++) {
        await orchPost(env, workNo, { kind: 'question', to: ['design'], summary: `質問${i + 1}` });
      }
      await env.hub.jobs.drainJobs();
      const rec = env.launcher.launched[1];
      assert.ok(rec !== undefined);
      await finishLaunch(env, rec, 0);
      await env.hub.jobs.drainJobs();
      const launchesAfter = launchRows(env).length;
      assert.equal(wakeRows(env)[5]?.status, 'rate_limited');
      env.clock.advanceMs(61 * 60_000);
      await env.hub.jobs.drainJobs();
      assert.equal(wakeRows(env)[5]?.status, 'rate_limited');
      assert.equal(launchRows(env).length, launchesAfter);
      const orig = env.hub.jobs.scheduleLaunch.bind(env.hub.jobs);
      env.hub.jobs.scheduleLaunch = (r) => orig(r, false);
      await orchPost(env, workNo, { kind: 'question', to: ['design'], summary: '新しい質問' });
      const last = wakeRows(env).at(-1);
      assert.ok(last !== undefined && ['pending', 'reserved'].includes(last.status), last?.status);
    } finally {
      await closeEnv(env);
    }
  });

  it('A-19: 状態遷移による起動は wake_requests に行を作らず、上限に達した枠でも予約される', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      const rec0 = await deliverDesign(env, workNo);
      void rec0;
      const buildSlot = slotIdOf(env, workNo, 'build');
      const anyPost = maxPostId(env);
      for (let i = 0; i < 5; i++) {
        env.hub.db
          .prepare(
            "INSERT INTO wake_requests (ticket_id, slot_id, cause, post_id, status, created_at) VALUES (?, ?, 'mention', ?, 'superseded', ?)",
          )
          .run(ticketOf(env, workNo).id, buildSlot, anyPost, env.clock.now());
      }
      // superseded は数えないので、launched で上限に達した状態にする
      env.hub.db.prepare("UPDATE wake_requests SET status = 'launched'").run();
      const rowsBefore = wakeRows(env).length;
      const rec = await approveDesign(env, workNo);
      assert.ok(rec !== undefined, '設計承認による製造の起動は、上限に達した枠でも予約される');
      assert.equal(wakeRows(env).length, rowsBefore);
      assert.equal(launchRows(env).filter((l) => l.slot_id === buildSlot).length, 1);
    } finally {
      await closeEnv(env);
    }
  });

  it('A-20: 製造の枠への遷移による予約が待ち行列にある間に answer の起動が入って世代が進んでも、予約は取り消されず、その終了の後に起動される', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      await approveDesign(env, workNo);
      await deliverBuild(env);
      await env.hub.jobs.drainJobs();
      // 検収の不合格 → 製造へ差し戻し（遷移による製造の起動の予約）。予約は待ち行列に置いたままにする
      const acc = env.launcher.launched[2];
      assert.ok(acc !== undefined, '検収の起動がありません');
      const conn = await connectInMemoryMcp(env.hub, acc.token, env.orchToken);
      try {
        await callMcpTool(conn.client, 'claim_contract', { idempotency_key: key(env, 'aclaim') });
        const fail = await callMcpTool(conn.client, 'submit_verdict', {
          idempotency_key: key(env, 'vfail'),
          verdict: 'fail',
          findings: [{ title: '指摘', detail: '直す' }],
          proposed_return: 'building',
        });
        assert.equal(fail.outcome, 'accepted');
      } finally {
        await conn.close();
      }
      await env.hub.jobs.drainJobs();
      const origSchedule = env.hub.jobs.scheduleLaunch.bind(env.hub.jobs);
      let held = 0;
      env.hub.jobs.scheduleLaunch = (r, autoStart) => {
        if ((r.wakeRequestIds ?? []).length === 0 && r.phase === 'build' && held === 0) {
          held += 1;
          origSchedule(r, false);
          return;
        }
        origSchedule(r, autoStart);
      };
      const dec = await callMcpTool(env.orch.client, 'decide_return', {
        idempotency_key: key(env, 'dec'),
        work_no: workNo,
        return_to: 'building',
      });
      assert.equal(dec.outcome, 'accepted');
      assert.equal(held, 1, '遷移による製造の予約を待ち行列に置いたこと');
      // 製造担当に回答のない質問があるので、出すべき成果はなく、起こす起動は answer になる（2.5.1）
      seedAssigneeQuestion(env, workNo, slotIdOf(env, workNo, 'build'));
      const launchesBefore = env.launcher.launched.length;
      const q = await orchPost(env, workNo, { kind: 'question', to: ['build'], summary: '製造担当へ質問' });
      assert.equal(q.outcome, 'accepted');
      await waitUntil(() => env.launcher.launched.length === launchesBefore + 1);
      const drain = env.hub.jobs.drainJobs();
      await sleep(50);
      assert.equal(
        env.launcher.launched.length,
        launchesBefore + 1,
        '回答の起動の終了まで、遷移による予約は起動されない',
      );
      const answerRec = env.launcher.launched[launchesBefore];
      assert.ok(answerRec !== undefined && answerRec.resolveExit !== undefined);
      answerRec.resolveExit({ type: 'exit', code: 0, signal: null });
      await drain;
      await waitUntil(() => env.launcher.launched.length === launchesBefore + 2);
      const buildSlot = slotIdOf(env, workNo, 'build');
      const rows = launchRows(env).filter((l) => l.slot_id === buildSlot);
      assert.deepEqual(
        rows.map((l) => l.purpose),
        ['work', 'answer', 'work'],
      );
      assert.equal(rows[2]?.generation, 3, '起動の世代が進んでも、遷移による予約は起動される');
      assert.ok((rows[1]?.ended_at ?? 'z') <= (rows[2]?.started_at ?? ''));
      assert.notEqual(ticketOf(env, workNo).state, 'paused');
    } finally {
      await closeEnv(env);
    }
  });

  it('A-20b: 新しい起動の前の後始末で止められる旧起動は killed で終わり、障害にならず、チケットは一時停止にならない', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      const rec = await deliverDesign(env, workNo);
      const ticket = ticketOf(env, workNo);
      const designSlot = slotIdOf(env, workNo, 'design');
      // 設計の起動記録を、プロセスの控えのある未終了の状態に戻す（予約の処理の時点で旧起動が残っている形）
      env.hub.db
        .prepare(
          `UPDATE launches SET ended_at = NULL, end_reason = NULL, exit_code = NULL, revoked_at = NULL,
             revoke_reason = NULL, pgid = 4242, pg_started_at = '2026-12-09T00:00:00.000Z' WHERE id = ?`,
        )
        .run(rec.launchId);
      const failuresBefore = failureNotices(env).length;
      env.hub.jobs.scheduleLaunch({
        ticketId: ticket.id,
        workNo,
        phase: 'design',
        rosterVersion: 1,
        slotId: designSlot,
        expectedMaxGen: 1,
        triggerSeq: ticket.last_transition_seq,
      });
      await env.hub.jobs.drainJobs();
      const old = launchRows(env).find((l) => l.id === rec.launchId);
      assert.equal(old?.end_reason, 'killed');
      assert.notEqual(ticketOf(env, workNo).state, 'paused');
      assert.equal(failureNotices(env).length, failuresBefore, '障害の通知は出ない');
      assert.equal(
        (
          env.hub.db
            .prepare('SELECT COUNT(*) AS n FROM transitions WHERE ticket_id = ? AND transition_no = 20')
            .get(ticket.id) as { n: number }
        ).n,
        0,
      );
    } finally {
      await closeEnv(env);
    }
  });
});

describe('Issue 16 A-21: 台帳の版の移し替え', () => {
  it('A-21: 版1の台帳は版2へ移り、既存の起動記録の purpose は work、既存の投稿の reply_to_post_id は NULL。版3は起動を止める', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-i16-mig-'));
    try {
      const v1Path = path.join(dir, 'v1.db');
      const raw = new DatabaseSync(v1Path);
      raw.exec('PRAGMA foreign_keys = OFF;');
      const v1Ddl = LEDGER_DDL.filter((d) => !d.includes('wake_requests'))
        .map((d) => d.replace(/\n {2}purpose .*?,\n/, '\n'))
        .map((d) => d.replace('\n  reply_to_post_id INTEGER,', ''));
      for (const ddl of v1Ddl) raw.exec(ddl);
      const now = '2026-12-09T00:00:00.000Z';
      raw.exec(
        `INSERT INTO projects (id, name, repo_path, default_base_branch, operation_mode, supervisor_git_name, supervisor_git_email, created_at) VALUES (1, 'demo', '/x', 'main', 'trial', 'S', 's@example.invalid', '${now}');
         INSERT INTO tickets (id, project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by, state, route, return_count, last_transition_seq, created_at, updated_at) VALUES (1, 1, 1, 'NRK-0000013', 'r', '[]', 'main', 'noraneko/NRK-0000013', 'orchestrator', 'opened', 'normal', 0, 0, '${now}', '${now}');
         INSERT INTO posts (id, ticket_id, thread_seq, kind, author_kind, author_ref, to_json, summary, refs_json, at) VALUES (1, 1, 1, 'order', 'orchestrator', 'orchestrator', '[]', 's', '[]', '${now}');
         INSERT INTO rosters (id, ticket_id, version, proposed_by, independence_ok, independence_detail_json, created_at) VALUES (1, 1, 1, 'orchestrator', 1, '{}', '${now}');
         INSERT INTO roster_slots (id, roster_id, phase, is_lead, vendor, cli, model, model_vendor, in_table) VALUES (1, 1, 'design', 1, 'anthropic', 'claude', 'm', 'anthropic', 1);
         INSERT INTO clones (id, slot_id, path, owner_user, base_commit, created_at) VALUES (1, 1, '/c', 'w', '${'a'.repeat(40)}', '${now}');
         INSERT INTO assignees (id, slot_id, vendor, model, tags_json, available, git_author_name, git_author_email, assigned_at) VALUES (1, 1, 'anthropic', 'm', '[]', 1, 'n', 'e@example.invalid', '${now}');
         INSERT INTO launches (id, assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json, home, path_env, clone_id, deadline_at, started_at) VALUES (1, 1, 1, 1, 1, '${'b'.repeat(64)}', 'w', 'claude', '[]', '/h', '/usr/bin', 1, '${now}', '${now}');`,
      );
      raw.exec('PRAGMA user_version = 1;');
      raw.close();

      const db = openLedger(v1Path);
      try {
        assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 2);
        assert.equal(
          (db.prepare('SELECT purpose FROM launches WHERE id = 1').get() as { purpose: string }).purpose,
          'work',
        );
        assert.equal(
          (db.prepare('SELECT reply_to_post_id FROM posts WHERE id = 1').get() as { reply_to_post_id: number | null })
            .reply_to_post_id,
          null,
        );
        assert.equal((db.prepare('SELECT COUNT(*) AS n FROM wake_requests').get() as { n: number }).n, 0);
      } finally {
        db.close();
      }

      const v3Path = path.join(dir, 'v3.db');
      const raw3 = new DatabaseSync(v3Path);
      for (const ddl of LEDGER_DDL) raw3.exec(ddl);
      raw3.exec('PRAGMA user_version = 3;');
      raw3.close();
      assert.throws(() => openLedger(v3Path), /台帳の版が一致しません/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Issue 16 A-22: 既存の試験', () => {
  it('A-22: 既存の試験は npm run check で全部通る。ここでは、この Issue の試験が A-01〜A-21 まで揃っていることだけ確かめる', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL(import.meta.url), 'utf8');
    for (let n = 1; n <= 21; n++) {
      const id = `A-${String(n).padStart(2, '0')}`;
      assert.ok(src.includes(`it('${id}`), `${id} の試験がありません`);
    }
  });
});
