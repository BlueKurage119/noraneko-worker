import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { HubConfig, WorkNo } from '../../src/contracts/common.ts';
import type { Envelope } from '../../src/contracts/envelope.ts';
import type { CancelStampInput, PauseStampInput, ResumeStampInput } from '../../src/contracts/ui-api.ts';
import {
  applyTransition,
  confirmProcessEnded,
  createHub,
  formatWorkNo,
  hashToken,
  recordOperationLog,
  TRANSITION_TABLE,
  withImmediateTransaction,
} from '../../src/hub/index.ts';
import { insertPost } from '../../src/hub/state-machine.ts';
import { slotDeliveredInCurrentTurn } from '../../src/hub/wake.ts';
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
import { CLONES_V3_DDL } from './legacy-ledger.ts';

// Issue 28（一時停止からの再開、取消し、A-14e）の受け入れ試験 B-01〜B-22

// 操作記録のうち、冪等の控えの応答を返したもの（detail に cached）の数
function cachedOpLogCount(env: { hub: { db: import('node:sqlite').DatabaseSync } }): number {
  return (
    env.hub.db.prepare('SELECT COUNT(*) AS n FROM operation_log WHERE detail LIKE \'%"cached":true%\'').get() as {
      n: number;
    }
  ).n;
}

const SESS = { session_ref: 'sup-sess-i28' };

interface Env {
  tmpDir: string;
  dbPath: string;
  clock: FakeClock;
  git: FakeHubGitPort;
  launcher: FakeLauncherPort;
  hub: ReturnType<typeof createHub>;
  orch: Awaited<ReturnType<typeof connectInMemoryMcp>>;
  orchToken: string;
  seq: number;
}

const ORCH_TOKEN = 'orch-token-issue28';

async function makeEnv(
  opts: {
    config?: Partial<HubConfig>;
    tmpDir?: string;
    dbPath?: string;
    clockStart?: string;
    carry?: Env;
    // 冪等キーの採番の始まり。再起動をまたぐ試験では、起動ごとに違う値にして、控えの応答で通らないようにする
    keyBase?: number;
  } = {},
): Promise<Env> {
  const tmpDir = opts.tmpDir ?? mkdtempSync(path.join(os.tmpdir(), 'noraneko-i28-'));
  const dbPath = opts.dbPath ?? ':memory:';
  const clock = new FakeClock(opts.clockStart);
  const git = new FakeHubGitPort();
  if (opts.carry !== undefined) {
    for (const [k, v] of opts.carry.git.branches) git.branches.set(k, v);
  }
  const launcher = new FakeLauncherPort(git);
  const hub = createHub({
    dbPath,
    config: makeTestConfig({ wait_for_event_timeout_ms: 300, ...(opts.config ?? {}) }),
    orchestratorTokenHash: hashToken(ORCH_TOKEN),
    hubHomeDir: tmpDir,
    launcher,
    git,
    workerRuntime: createTestWorkerRuntime(tmpDir),
    now: clock.now,
  });
  const orch = await connectInMemoryMcp(hub, ORCH_TOKEN, ORCH_TOKEN);
  return { tmpDir, dbPath, clock, git, launcher, hub, orch, orchToken: ORCH_TOKEN, seq: opts.keyBase ?? 0 };
}

// 起動中のまま残った代役のプロセスを終わらせてから、ハブを閉じる。removeDir が偽なら、試験用の領域を残す（再起動の試験用）
async function closeEnv(env: Env, removeDir = true): Promise<void> {
  env.launcher.killRemaining = 0;
  env.launcher.killGate = null;
  env.launcher.startedGate = null;
  await env.orch.close();
  // 閉じる処理の最初の同期の部分で停止の印が付くので、その後に残りのプロセスを終わらせれば、障害の判定は走らない
  const closing = env.hub.close();
  for (const rec of env.launcher.launched) {
    rec.resolveExit?.({ type: 'exit', code: null, signal: 'SIGKILL' });
  }
  await closing;
  if (removeDir) rmSync(env.tmpDir, { recursive: true, force: true });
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

function accepted<T>(env: Envelope<T>): T {
  if (env.outcome !== 'accepted') {
    throw new Error(`accepted を期待しましたが ${env.outcome}（${env.rejection?.condition ?? ''}）でした`);
  }
  return env.hub;
}

// 読むだけの応答（unchanged）の中身
function readOut<T>(env: Envelope<T>): T {
  if (env.outcome !== 'unchanged') throw new Error(`unchanged を期待しましたが ${env.outcome} でした`);
  return env.hub;
}

function conditionOf<T>(env: Envelope<T>): string {
  if (env.outcome !== 'rejected') throw new Error(`rejected を期待しましたが ${env.outcome} でした`);
  return env.rejection.condition;
}

// ---- 台帳の読み出し ----

interface TicketLite {
  id: number;
  work_no: string;
  state: string;
  paused_from_state: string | null;
  pause_reasons_json: string;
  last_transition_seq: number;
}

function ticketOf(env: Env, workNo: WorkNo): TicketLite {
  return env.hub.db
    .prepare(
      'SELECT id, work_no, state, paused_from_state, pause_reasons_json, last_transition_seq FROM tickets WHERE work_no = ?',
    )
    .get(workNo) as unknown as TicketLite;
}

interface LaunchLite {
  id: number;
  slot_id: number;
  generation: number;
  purpose: string;
  token_hash: string;
  pgid: number | null;
  started_at: string;
  ended_at: string | null;
  end_reason: string | null;
  exit_code: number | null;
  revoked_at: string | null;
  revoke_reason: string | null;
}

function launchesOf(env: Env, workNo: WorkNo): LaunchLite[] {
  return env.hub.db
    .prepare(
      `SELECT l.id, l.slot_id, l.generation, l.purpose, l.token_hash, l.pgid, l.started_at, l.ended_at, l.end_reason,
              l.exit_code, l.revoked_at, l.revoke_reason
       FROM launches l JOIN tickets t ON t.id = l.ticket_id WHERE t.work_no = ? ORDER BY l.id`,
    )
    .all(workNo) as unknown as LaunchLite[];
}

function launchById(env: Env, id: number): LaunchLite {
  return env.hub.db
    .prepare(
      `SELECT id, slot_id, generation, purpose, token_hash, pgid, started_at, ended_at, end_reason, exit_code, revoked_at, revoke_reason
       FROM launches WHERE id = ?`,
    )
    .get(id) as unknown as LaunchLite;
}

interface TransitionLite {
  transition_no: number;
  operation: string;
  actor_kind: string;
  from_state: string | null;
  to_state: string;
  at: string;
}

function transitionsOf(env: Env, workNo: WorkNo): TransitionLite[] {
  return env.hub.db
    .prepare(
      `SELECT tr.transition_no, tr.operation, tr.actor_kind, tr.from_state, tr.to_state, tr.at
       FROM transitions tr JOIN tickets t ON t.id = tr.ticket_id WHERE t.work_no = ? ORDER BY tr.ticket_seq`,
    )
    .all(workNo) as unknown as TransitionLite[];
}

function transitionCount(env: Env, workNo: WorkNo, no: number, operation?: string): number {
  return transitionsOf(env, workNo).filter(
    (t) => t.transition_no === no && (operation === undefined || t.operation === operation),
  ).length;
}

function approvalCount(env: Env, kind: string): number {
  return (env.hub.db.prepare('SELECT COUNT(*) AS n FROM approval_records WHERE kind = ?').get(kind) as { n: number }).n;
}

function allApprovalCount(env: Env): number {
  return (env.hub.db.prepare('SELECT COUNT(*) AS n FROM approval_records').get() as { n: number }).n;
}

function allTransitionCount(env: Env): number {
  return (env.hub.db.prepare('SELECT COUNT(*) AS n FROM transitions').get() as { n: number }).n;
}

function opLogCount(env: Env, operation: string, result: string): number {
  return (
    env.hub.db
      .prepare('SELECT COUNT(*) AS n FROM operation_log WHERE operation = ? AND result = ?')
      .get(operation, result) as { n: number }
  ).n;
}

// 宛先に orchestrator と supervisor を含むハブ名義の notice のうち、要約に句を含むものの数（2.10）
function noticeCount(env: Env, workNo: WorkNo, phrase: string): number {
  const rows = env.hub.db
    .prepare(
      `SELECT p.summary, p.to_json FROM posts p JOIN tickets t ON t.id = p.ticket_id
       WHERE t.work_no = ? AND p.kind = 'notice' AND p.author_kind = 'hub'`,
    )
    .all(workNo) as unknown as Array<{ summary: string; to_json: string }>;
  return rows.filter((r) => {
    const to = JSON.parse(r.to_json) as string[];
    return to.includes('orchestrator') && to.includes('supervisor') && r.summary.includes(phrase);
  }).length;
}

function noticeSummaries(env: Env, workNo: WorkNo, phrase: string): string[] {
  const rows = env.hub.db
    .prepare(
      `SELECT p.summary FROM posts p JOIN tickets t ON t.id = p.ticket_id
       WHERE t.work_no = ? AND p.kind = 'notice' AND p.author_kind = 'hub' ORDER BY p.id`,
    )
    .all(workNo) as unknown as Array<{ summary: string }>;
  return rows.map((r) => r.summary).filter((s) => s.includes(phrase));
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

function launchesOfPhase(env: Env, workNo: WorkNo, phase: 'design' | 'build' | 'accept'): LaunchLite[] {
  const slotId = slotIdOf(env, workNo, phase);
  return launchesOf(env, workNo).filter((l) => l.slot_id === slotId);
}

function recOf(env: Env, workNo: WorkNo, phase: 'design' | 'build' | 'accept'): LaunchedWorkerRecord {
  const last = launchesOfPhase(env, workNo, phase).at(-1);
  assert.ok(last !== undefined, `${phase} の起動記録がありません`);
  const rec = env.launcher.launched.find((r) => r.launchId === last.id);
  assert.ok(rec !== undefined, `${phase} の起動の代役の記録がありません`);
  return rec;
}

async function waitEnded(env: Env, launchId: number): Promise<void> {
  await waitUntil(() => launchById(env, launchId).ended_at !== null);
}

// 起動中のプロセスを、指定の終了コードで終わらせる
async function finishLaunch(env: Env, rec: LaunchedWorkerRecord, code: number): Promise<void> {
  assert.ok(rec.resolveExit !== undefined, '終了の合図を受ける状態ではありません');
  rec.resolveExit({ type: 'exit', code, signal: null });
  await waitEnded(env, rec.launchId);
  await env.hub.jobs.drainJobs();
}

// ---- 業務の進め方の部品 ----

async function openTicket(env: Env): Promise<WorkNo> {
  const post = await callMcpTool<{ work_no: WorkNo }>(env.orch.client, 'post_contract', {
    idempotency_key: key(env, 'post'),
    project: 'demo',
    requirement: 'Issue 28 の試験',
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

async function deliverDesign(env: Env, workNo: WorkNo): Promise<void> {
  const rec = recOf(env, workNo, 'design');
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

async function stampDesignApproval(env: Env, workNo: WorkNo, requestId: number): Promise<void> {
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
    { session_ref: 'sup-sess-i28-design' },
  );
  assert.equal(res.outcome, 'accepted');
}

async function approveDesign(env: Env, workNo: WorkNo): Promise<void> {
  const requestId = await requestApproval(env, workNo);
  await stampDesignApproval(env, workNo, requestId);
  await env.hub.jobs.drainJobs();
}

// 設計を納品し、承認依頼まで出した状態（設計承認待ち）
async function toAwaitingApproval(env: Env): Promise<WorkNo> {
  const workNo = await openTicket(env);
  await proposeRoster(env, workNo);
  await deliverDesign(env, workNo);
  await requestApproval(env, workNo);
  return workNo;
}

// 製造中で、製造担当のプロセスが起動中の状態
async function toBuilding(env: Env): Promise<{ workNo: WorkNo; build: LaunchedWorkerRecord }> {
  const workNo = await openTicket(env);
  await proposeRoster(env, workNo);
  await deliverDesign(env, workNo);
  await approveDesign(env, workNo);
  return { workNo, build: recOf(env, workNo, 'build') };
}

// 製造の納品（受理）まで。後処理の完了は待たない
async function submitBuild(env: Env, workNo: WorkNo): Promise<LaunchedWorkerRecord> {
  const rec = recOf(env, workNo, 'build');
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
  return rec;
}

// 製造の納品から、作業ブランチの更新・検査・検収の起動まで（検収担当のプロセスが起動中）
async function toAccepting(env: Env): Promise<{ workNo: WorkNo; accept: LaunchedWorkerRecord }> {
  const { workNo } = await toBuilding(env);
  const build = await submitBuild(env, workNo);
  await env.hub.jobs.drainJobs();
  await waitEnded(env, build.launchId);
  return { workNo, accept: recOf(env, workNo, 'accept') };
}

async function failVerdict(env: Env, workNo: WorkNo): Promise<void> {
  const rec = recOf(env, workNo, 'accept');
  const conn = await connectInMemoryMcp(env.hub, rec.token, env.orchToken);
  try {
    await callMcpTool(conn.client, 'claim_contract', { idempotency_key: key(env, 'aclaim') });
    const res = await callMcpTool(conn.client, 'submit_verdict', {
      idempotency_key: key(env, 'verdict'),
      verdict: 'fail',
      findings: [{ title: 'バグ', detail: '修正必要' }],
      proposed_return: 'building',
    });
    assert.equal(res.outcome, 'accepted');
  } finally {
    await conn.close();
  }
  await env.hub.jobs.drainJobs();
  await waitEnded(env, rec.launchId);
}

// ---- 判子の入力 ----

function pauseInput(
  env: Env,
  workNo: WorkNo,
  o: { key?: string; reason?: string; seq?: number } = {},
): PauseStampInput {
  const t = ticketOf(env, workNo);
  return {
    idempotency_key: o.key ?? key(env, 'pause'),
    work_no: workNo,
    shown_target: {
      state: t.state as PauseStampInput['shown_target']['state'],
      last_transition_seq: o.seq ?? t.last_transition_seq,
    },
    reason: o.reason ?? '試験の一時停止',
  };
}

function resumeInput(
  env: Env,
  workNo: WorkNo,
  o: { key?: string; seq?: number; clones?: ResumeStampInput['shown_clones'] } = {},
): ResumeStampInput {
  const t = ticketOf(env, workNo);
  return {
    idempotency_key: o.key ?? key(env, 'resume'),
    work_no: workNo,
    shown_target: { state: 'paused', last_transition_seq: o.seq ?? t.last_transition_seq },
    shown_clones: o.clones ?? [],
  };
}

function cancelInput(
  env: Env,
  workNo: WorkNo,
  o: { key?: string; reason?: string; seq?: number; clones?: CancelStampInput['shown_clones'] } = {},
): CancelStampInput {
  const t = ticketOf(env, workNo);
  return {
    idempotency_key: o.key ?? key(env, 'cancel'),
    work_no: workNo,
    shown_target: {
      state: t.state as CancelStampInput['shown_target']['state'],
      last_transition_seq: o.seq ?? t.last_transition_seq,
    },
    reason: o.reason ?? '試験の取消し',
    shown_clones: o.clones ?? [],
  };
}

const pause = (env: Env, workNo: WorkNo, o: Parameters<typeof pauseInput>[2] = {}) =>
  env.hub.stamps.submitPause(pauseInput(env, workNo, o), SESS);
const resume = (env: Env, workNo: WorkNo, o: Parameters<typeof resumeInput>[2] = {}) =>
  env.hub.stamps.submitResume(resumeInput(env, workNo, o), SESS);
const cancel = (env: Env, workNo: WorkNo, o: Parameters<typeof cancelInput>[2] = {}) =>
  env.hub.stamps.submitCancel(cancelInput(env, workNo, o), SESS);

// 画面の確かめの結果の枠ごとの差分をそのまま渡して再開する
async function resumeWithCheck(env: Env, workNo: WorkNo, o: { key?: string } = {}) {
  const check = readOut(await env.hub.stamps.getStampCheck(workNo));
  return await resume(env, workNo, { ...o, clones: check.clones });
}

// 直接台帳に足したチケット（起動を使わずに、判子の拒否の条件を確かめる用）
function seedTicket(
  env: Env,
  o: { state: string; pausedFrom?: string | null; reasons?: string[]; lastSeq?: number },
): WorkNo {
  const nextSeq = (env.hub.db.prepare('SELECT COALESCE(MAX(work_seq), 0) + 1 AS n FROM tickets').get() as { n: number })
    .n;
  const workNo = formatWorkNo(nextSeq);
  const at = env.clock.now();
  env.hub.db
    .prepare(
      `INSERT INTO tickets (
        project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by,
        state, route, last_transition_seq, created_at, updated_at, paused_from_state, pause_reasons_json
      ) VALUES (1, ?, ?, '要件', '["条件"]', 'main', ?, 'orchestrator', ?, 'normal', ?, ?, ?, ?, ?)`,
    )
    .run(
      nextSeq,
      workNo,
      `noraneko/${workNo}`,
      o.state,
      o.lastSeq ?? 1,
      at,
      at,
      o.pausedFrom ?? null,
      JSON.stringify(o.reasons ?? []),
    );
  return workNo;
}

// 統括が待っている状態（wait_for_event を呼んでいる間）で処理を行う
async function withOrchWaiting<T>(env: Env, waiting: boolean, fn: () => Promise<T>): Promise<T> {
  if (!waiting) return await fn();
  const maxPost = (env.hub.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM posts').get() as { m: number }).m;
  const w = callMcpTool(env.orch.client, 'wait_for_event', { after_event_id: maxPost });
  await sleep(30);
  try {
    return await fn();
  } finally {
    await w.catch(() => undefined);
  }
}

function killCallsFor(env: Env, pgid: number): number {
  return env.launcher.calls.filter((c) => c.op === 'killProcessGroup' && c.detail?.pgid === pgid).length;
}

// ---- 試験 ----

describe('Issue 28 B-01: 遷移表と状態機械', () => {
  it('B-01: 初回範囲の行、altCommits、applyTransition の照合、再開の後の停止の情報の消去', async () => {
    const env = await makeEnv();
    try {
      const firstScope = TRANSITION_TABLE.filter((r) => r.inFirstScope).map((r) => r.no);
      assert.deepEqual(firstScope, [1, 2, 4, 5, 6, 8, 11, 12, 13, 14, 17, 20, 22, 24, 29]);
      assert.deepEqual(TRANSITION_TABLE[19]?.altCommits, [{ op: 'stamp_pause', actor: 'supervisor', role: 'commit' }]);
      assert.deepEqual(TRANSITION_TABLE[21]?.altCommits, [{ op: 'stamp_resume', actor: 'supervisor', role: 'commit' }]);
      assert.deepEqual(
        TRANSITION_TABLE.filter((r) => r.altCommits !== undefined).map((r) => r.no),
        [20, 22],
      );

      const a = seedTicket(env, { state: 'building' });
      const b = seedTicket(env, { state: 'building' });
      const idA = ticketOf(env, a).id;
      const idB = ticketOf(env, b).id;
      const base = {
        actor: 'supervisor' as const,
        actorKind: 'supervisor' as const,
        actorRef: 'supervisor',
        evidenceKind: null,
        evidenceRef: null,
      };

      // No.20 は stamp_pause@supervisor で成立し、stamp_resume@supervisor では例外
      assert.throws(() =>
        withImmediateTransaction(env.hub.db, () =>
          applyTransition(env.hub.db, {
            ...base,
            ticketId: idB,
            transitionNo: 20,
            operation: 'stamp_resume',
            toState: 'paused',
            at: env.clock.now(),
          }),
        ),
      );
      assert.equal(ticketOf(env, b).state, 'building');
      withImmediateTransaction(env.hub.db, () =>
        applyTransition(env.hub.db, {
          ...base,
          ticketId: idA,
          transitionNo: 20,
          operation: 'stamp_pause',
          toState: 'paused',
          at: env.clock.now(),
          pauseReasons: ['supervisor'],
        }),
      );
      const paused = ticketOf(env, a);
      assert.equal(paused.state, 'paused');
      assert.equal(paused.paused_from_state, 'building');
      assert.equal(paused.pause_reasons_json, '["supervisor"]');

      // No.22 は paused_from_state と違う toState で例外、合えば成立して停止の情報が消える
      assert.throws(() =>
        withImmediateTransaction(env.hub.db, () =>
          applyTransition(env.hub.db, {
            ...base,
            ticketId: idA,
            transitionNo: 22,
            operation: 'stamp_resume',
            toState: 'designing',
            at: env.clock.now(),
          }),
        ),
      );
      assert.equal(ticketOf(env, a).state, 'paused');
      withImmediateTransaction(env.hub.db, () =>
        applyTransition(env.hub.db, {
          ...base,
          ticketId: idA,
          transitionNo: 22,
          operation: 'stamp_resume',
          toState: 'building',
          at: env.clock.now(),
        }),
      );
      const resumed = ticketOf(env, a);
      assert.equal(resumed.state, 'building');
      assert.equal(resumed.paused_from_state, null);
      assert.equal(resumed.pause_reasons_json, '[]');
    } finally {
      await closeEnv(env);
    }
  });
});

describe('Issue 28 B-02〜B-06: 一時停止の判子と、起動を止める処理', () => {
  it('B-02: 製造中の一時停止の判子で、起動中のプロセスが止まり、識別子が失効する（統括が待っていない場合と待っている場合）', async () => {
    for (const waiting of [false, true]) {
      const env = await makeEnv();
      try {
        const { workNo, build } = await toBuilding(env);
        const launchId = build.launchId;
        const res = await withOrchWaiting(env, waiting, () => pause(env, workNo, { reason: '試験の理由' }));
        const out = accepted(res);
        assert.deepEqual(out.stopping_launch_ids, [launchId]);
        assert.equal(out.state, 'paused');
        assert.equal(out.transition_no, 20);

        const t = ticketOf(env, workNo);
        assert.equal(t.state, 'paused');
        assert.equal(t.paused_from_state, 'building');
        assert.equal(t.pause_reasons_json, '["supervisor"]');
        const trs = transitionsOf(env, workNo).filter((x) => x.transition_no === 20);
        assert.equal(trs.length, 1);
        assert.equal(trs[0]?.operation, 'stamp_pause');
        assert.equal(trs[0]?.actor_kind, 'supervisor');
        assert.equal(approvalCount(env, 'pause_command'), 1);
        assert.equal(launchById(env, launchId).revoke_reason, 'killed');

        await env.hub.jobs.drainJobs();
        assert.equal(killCallsFor(env, build.pgid), 1, `waiting=${waiting}`);
        const after = launchById(env, launchId);
        assert.equal(after.end_reason, 'killed');
        assert.ok(after.ended_at !== null);
        assert.ok(!ticketOf(env, workNo).pause_reasons_json.includes('cli_failure'));
        assert.equal(noticeCount(env, workNo, '監督の指令で一時停止しました'), 1, `waiting=${waiting}`);
      } finally {
        await closeEnv(env);
      }
    }
  });

  it('B-02b: 失効済み・期限切れ済みの起動の理由を書き換えず、停止の応答待ちの間の期限切れでも killed を保つ', async () => {
    // ① 納品で失効済み・未終了の起動
    {
      const env = await makeEnv();
      try {
        const { workNo, build } = await toBuilding(env);
        env.hub.db
          .prepare("UPDATE launches SET revoked_at = ?, revoke_reason = 'delivered' WHERE id = ?")
          .run(env.clock.now(), build.launchId);
        accepted(await pause(env, workNo));
        assert.equal(launchById(env, build.launchId).revoke_reason, 'delivered');
        await env.hub.jobs.drainJobs();
        const l = launchById(env, build.launchId);
        assert.equal(l.revoke_reason, 'delivered');
        // 納品後の停止（delivered）の終了は、今のコードのとおり killed
        assert.equal(l.end_reason, 'killed');
      } finally {
        await closeEnv(env);
      }
    }
    // ② 期限切れで終了を記録済みの起動
    {
      const env = await makeEnv();
      try {
        const { workNo, build } = await toBuilding(env);
        env.hub.db
          .prepare(
            "UPDATE launches SET ended_at = ?, end_reason = 'timeout', revoked_at = ?, revoke_reason = 'killed' WHERE id = ?",
          )
          .run(env.clock.now(), env.clock.now(), build.launchId);
        accepted(await pause(env, workNo));
        await env.hub.jobs.drainJobs();
        assert.equal(launchById(env, build.launchId).end_reason, 'timeout');
        assert.equal(killCallsFor(env, build.pgid), 0);
      } finally {
        await closeEnv(env);
      }
    }
    // ③ 停止の応答待ちの間に、本物の期限切れのタイマーが発火する
    {
      const env = await makeEnv({ config: { launch_timeout_ms: 1500 } });
      // 途中の照合が落ちても、止めている応答を解除して、ハブの終了待ちで試験が止まらないようにする
      let release: () => void = () => undefined;
      try {
        const { workNo, build } = await toBuilding(env);
        env.launcher.killGate = new Promise<void>((r) => {
          release = r;
        });
        accepted(await pause(env, workNo));
        await waitUntil(() => killCallsFor(env, build.pgid) >= 1);
        // タイマーの発火は、ハブが持つタイマーの表から外れることで見て待つ（発火すると handleLaunchTimeout が走る）。
        // 発火した後も、応答を止めているので終了は記録されない
        const l0 = launchById(env, build.launchId);
        assert.equal(l0.ended_at, null);
        const timers = (env.hub.jobs as unknown as { launchTimers: Map<number, unknown> }).launchTimers;
        assert.ok(timers.has(build.launchId));
        await waitUntil(() => !timers.has(build.launchId), 3000);
        assert.equal(launchById(env, build.launchId).ended_at, null);
        release();
        await env.hub.jobs.drainJobs();
        const l = launchById(env, build.launchId);
        assert.equal(l.end_reason, 'killed');
        assert.equal(ticketOf(env, workNo).pause_reasons_json, '["supervisor"]');
      } finally {
        release();
        await closeEnv(env);
      }
    }
  });

  it('B-03: 待ち行列の予約と起こす仕事の行が取り消され、鍵待ちの起こす仕事の予約からは起動記録ができない', async () => {
    // ① 遷移による予約が台帳の待ちにある間
    {
      const env = await makeEnv();
      try {
        const workNo = await openTicket(env);
        await proposeRoster(env, workNo);
        await deliverDesign(env, workNo);
        const requestId = await requestApproval(env, workNo);
        env.hub.jobs.setScannerPausedForTest(true);
        await stampDesignApproval(env, workNo, requestId);
        const before = launchesOf(env, workNo).length;
        accepted(await pause(env, workNo));
        env.hub.jobs.setScannerPausedForTest(false);
        env.hub.jobs.notifyLaunchScanner();
        await env.hub.jobs.drainJobs();
        assert.equal(launchesOf(env, workNo).length, before);
        assert.equal(ticketOf(env, workNo).state, 'paused');
        const resRow = env.hub.db
          .prepare('SELECT status, close_reason FROM launch_reservations ORDER BY id DESC LIMIT 1')
          .get() as { status: string; close_reason: string | null };
        assert.equal(resRow.status, 'cancelled');
        assert.equal(resRow.close_reason, 'ticket_not_workable');
      } finally {
        await closeEnv(env);
      }
    }
    // ② 起こす仕事の pending・reserved の行がある間
    {
      const env = await makeEnv();
      try {
        const { workNo } = await toBuilding(env);
        const t = ticketOf(env, workNo);
        const orderPost = env.hub.db
          .prepare("SELECT id FROM posts WHERE ticket_id = ? AND kind = 'order'")
          .get(t.id) as {
          id: number;
        };
        const buildSlot = slotIdOf(env, workNo, 'build');
        const insert = env.hub.db.prepare(
          `INSERT INTO wake_requests (ticket_id, slot_id, cause, post_id, status, created_at)
           VALUES (?, ?, 'mention', ?, ?, ?)`,
        );
        insert.run(t.id, buildSlot, orderPost.id, 'pending', env.clock.now());
        insert.run(t.id, buildSlot, orderPost.id, 'reserved', env.clock.now());
        const before = launchesOf(env, workNo).length;
        accepted(await pause(env, workNo));
        await env.hub.jobs.drainJobs();
        assert.equal(launchesOf(env, workNo).length, before);
        const rows = env.hub.db.prepare('SELECT status, close_reason FROM wake_requests').all() as unknown as Array<{
          status: string;
          close_reason: string | null;
        }>;
        assert.equal(rows.length, 2);
        for (const r of rows) {
          assert.equal(r.status, 'superseded');
          assert.equal(r.close_reason, 'ticket_not_workable');
        }
      } finally {
        await closeEnv(env);
      }
    }
    // ③ 鍵を試験が取った状態で、起こす仕事の予約と一時停止の判子を重ね、鍵を放してから再開する。
    // 鍵を取る順は、片方の鍵取りを試験が止めて、両方の順を決めて流す（本体には試験用の口を足さない）
    for (const first of ['stop', 'reservation'] as const) {
      const env = await makeEnv();
      const jobs = env.hub.jobs;
      const origAcquire = jobs.tryAcquireTicketLock.bind(jobs);
      try {
        const { workNo } = await toBuilding(env);
        const t = ticketOf(env, workNo);
        const orderPost = env.hub.db
          .prepare("SELECT id FROM posts WHERE ticket_id = ? AND kind = 'order'")
          .get(t.id) as {
          id: number;
        };
        const designSlot = slotIdOf(env, workNo, 'design');
        env.hub.db
          .prepare(
            `INSERT INTO wake_requests (ticket_id, slot_id, cause, post_id, status, created_at)
             VALUES (?, ?, 'mention', ?, 'pending', ?)`,
          )
          .run(t.id, designSlot, orderPost.id, env.clock.now());
        // 鍵を取ろうとしている側を、呼出しの経路で見分けて競合の順を決めて流す
        let deniedCount = 0;
        if (first === 'stop') {
          jobs.tryAcquireTicketLock = (id: number) => {
            const stack = new Error().stack ?? '';
            if (stack.includes('executeSlotCandidate')) {
              deniedCount += 1;
              return false;
            }
            return origAcquire(id);
          };
          assert.equal(origAcquire(t.id), true);
          jobs.notifyLaunchScanner();
          await waitUntil(() => deniedCount > 0);
          accepted(await pause(env, workNo));
          jobs.releaseTicketLock(t.id);
          await waitUntil(() => !jobs.isStopping(t.id));
        } else {
          // 予約の処理が鍵を取って createClone している間に一時停止を押し、stop 側が鍵待ちになる順を作る
          let releaseClone: () => void = () => undefined;
          let cloneEntered = false;
          const origCreateClone = env.launcher.createClone.bind(env.launcher);
          env.launcher.createClone = async (req) => {
            env.launcher.createClone = origCreateClone;
            cloneEntered = true;
            await new Promise<void>((r) => {
              releaseClone = r;
            });
            return await origCreateClone(req);
          };
          jobs.tryAcquireTicketLock = (id: number) => {
            const ok = origAcquire(id);
            const stack = new Error().stack ?? '';
            if (!ok && stack.includes('runStopTicketLaunches')) {
              deniedCount += 1;
            }
            return ok;
          };
          jobs.notifyLaunchScanner();
          await waitUntil(() => cloneEntered);
          accepted(await pause(env, workNo));
          await sleep(60);
          assert.equal(jobs.isStopping(t.id), true);
          releaseClone();
          await waitUntil(() => !jobs.isStopping(t.id));
        }
        assert.ok(deniedCount > 0, `${first} 先：後に回した側の鍵取りが止められていない`);
        jobs.tryAcquireTicketLock = origAcquire;
        await jobs.drainJobs();
        assert.equal(
          launchesOfPhase(env, workNo, 'design').length,
          1,
          `${first} 先：起こす仕事の予約から起動記録ができた`,
        );
        assert.equal(noticeSummaries(env, workNo, '起こせませんでした').length, 0, first);
        const supNotices = env.hub.db
          .prepare("SELECT summary FROM posts WHERE kind = 'notice' AND summary LIKE '%起こせませんでした%'")
          .all();
        assert.equal(supNotices.length, 0, first);

        const buildBefore = launchesOfPhase(env, workNo, 'build').length;
        accepted(await resume(env, workNo));
        await jobs.drainJobs();
        const buildLaunches = launchesOfPhase(env, workNo, 'build');
        assert.equal(buildLaunches.length, buildBefore + 1, first);
        assert.equal(buildLaunches.at(-1)?.purpose, 'work');
        assert.equal(launchesOfPhase(env, workNo, 'design').length, 1, first);
        assert.equal(noticeSummaries(env, workNo, '起こせませんでした').length, 0, first);
      } finally {
        jobs.tryAcquireTicketLock = origAcquire;
        await closeEnv(env);
      }
    }
  });

  it('B-04: プロセスの終了を確かめられないとき、再開は停止の処理中・起動中・終了未確認で拒否される', async () => {
    // ① remaining > 0（2.3：その場で終了を閉じ、launch_end_unconfirmed に積む）
    {
      const env = await makeEnv();
      try {
        const { workNo, build } = await toBuilding(env);
        env.launcher.killRemaining = 1;
        accepted(await pause(env, workNo));
        await env.hub.jobs.drainJobs();
        const afterKill = launchById(env, build.launchId);
        assert.notEqual(afterKill.ended_at, null);
        assert.equal(afterKill.end_reason, 'killed');
        assert.equal(noticeCount(env, workNo, 'プロセス終了確認に失敗'), 1);
        assert.equal(conditionOf(await resume(env, workNo)), 'slot_end_unconfirmed');
        // その後、遅れて exit フレームが届いても記録済みの end_reason は上書きされず、確認記録まで再開は拒否される
        build.resolveExit?.({ type: 'exit', code: 0, signal: null });
        await env.hub.jobs.drainJobs();
        assert.equal(launchById(env, build.launchId).end_reason, 'killed');
        assert.equal(conditionOf(await resume(env, workNo)), 'slot_end_unconfirmed');
      } finally {
        await closeEnv(env);
      }
    }
    // ② 停止の応答を止めておき、その間に終了の記録を先に届ける
    {
      const env = await makeEnv();
      try {
        const { workNo, build } = await toBuilding(env);
        let release: () => void = () => undefined;
        env.launcher.killGate = new Promise<void>((r) => {
          release = r;
        });
        env.launcher.killRemaining = 1;
        accepted(await pause(env, workNo));
        await waitUntil(() => killCallsFor(env, build.pgid) === 1);
        build.resolveExit?.({ type: 'exit', code: 0, signal: null });
        await waitEnded(env, build.launchId);
        assert.equal(conditionOf(await resume(env, workNo)), 'stop_in_progress');
        release();
        await env.hub.jobs.drainJobs();
        assert.equal(conditionOf(await resume(env, workNo)), 'slot_end_unconfirmed');
      } finally {
        await closeEnv(env);
      }
    }
    // ③ started の合図が遅れた起動に一時停止の判子を押す
    {
      const env = await makeEnv();
      try {
        const workNo = await openTicket(env);
        await proposeRoster(env, workNo);
        await deliverDesign(env, workNo);
        const requestId = await requestApproval(env, workNo);
        let releaseStarted: () => void = () => undefined;
        env.launcher.startedGate = new Promise<void>((r) => {
          releaseStarted = r;
        });
        await stampDesignApproval(env, workNo, requestId);
        await env.hub.jobs.drainJobs();
        const buildLaunch = launchesOfPhase(env, workNo, 'build').at(-1);
        assert.ok(buildLaunch !== undefined);
        assert.equal(buildLaunch.pgid, null);
        accepted(await pause(env, workNo));
        await env.hub.jobs.drainJobs();
        assert.equal(conditionOf(await resume(env, workNo)), 'stop_in_progress');

        let releaseKill: () => void = () => undefined;
        env.launcher.killGate = new Promise<void>((r) => {
          releaseKill = r;
        });
        env.launcher.killRemaining = 1;
        releaseStarted();
        env.launcher.startedGate = null;
        const rec = env.launcher.launched.find((r) => r.launchId === buildLaunch.id);
        assert.ok(rec !== undefined);
        await waitUntil(() => killCallsFor(env, rec.pgid) === 1);
        await waitUntil(() => rec.resolveExit !== undefined);
        rec.resolveExit?.({ type: 'exit', code: 0, signal: null });
        await waitEnded(env, buildLaunch.id);
        assert.equal(conditionOf(await resume(env, workNo)), 'stop_in_progress');
        releaseKill();
        await env.hub.jobs.drainJobs();
        assert.equal(conditionOf(await resume(env, workNo)), 'slot_end_unconfirmed');
      } finally {
        await closeEnv(env);
      }
    }
  });

  it('B-05: 一時停止の判子の拒否（遷移・承認記録は増えず、操作記録に拒否が1行）', async () => {
    const env = await makeEnv();
    try {
      const paused = seedTicket(env, { state: 'paused', pausedFrom: 'building', reasons: ['supervisor'], lastSeq: 2 });
      const done = seedTicket(env, { state: 'done', lastSeq: 2 });
      const building = seedTicket(env, { state: 'building', lastSeq: 2 });
      const cases: Array<{ name: string; input: PauseStampInput; condition: string }> = [
        { name: 'already_paused', input: pauseInput(env, paused), condition: 'already_paused' },
        { name: 'ticket_terminal', input: pauseInput(env, done), condition: 'ticket_terminal' },
        { name: 'empty_reason', input: pauseInput(env, building, { reason: '' }), condition: 'invalid_pause_input' },
        { name: 'blank_reason', input: pauseInput(env, building, { reason: '   ' }), condition: 'invalid_pause_input' },
        { name: 'stale', input: pauseInput(env, building, { seq: 1 }), condition: 'shown_target_stale' },
      ];
      for (const c of cases) {
        const tr = allTransitionCount(env);
        const ap = allApprovalCount(env);
        const logs = opLogCount(env, 'stamp_pause', 'rejected');
        const res = await env.hub.stamps.submitPause(c.input, SESS);
        assert.equal(conditionOf(res), c.condition, c.name);
        assert.equal(allTransitionCount(env), tr, c.name);
        assert.equal(allApprovalCount(env), ap, c.name);
        assert.equal(opLogCount(env, 'stamp_pause', 'rejected'), logs + 1, c.name);
      }
      assert.equal(ticketOf(env, building).state, 'building');
    } finally {
      await closeEnv(env);
    }
  });

  it('B-05b: 4000字の理由は、command の投稿と取消しの通知では先頭200字＋「…」になり、承認記録の入力では全文のまま残る', async () => {
    const env = await makeEnv();
    try {
      const longReason = `${'あ'.repeat(3999)}い`;
      const clipped = `${'あ'.repeat(200)}…`;
      const a = seedTicket(env, { state: 'building', lastSeq: 2 });
      accepted(await pause(env, a, { reason: longReason }));
      const cancelTarget = seedTicket(env, { state: 'building', lastSeq: 2 });
      accepted(await cancel(env, cancelTarget, { reason: longReason }));

      const summaries = (workNo: WorkNo, kind: string) =>
        (
          env.hub.db
            .prepare(
              `SELECT p.summary FROM posts p JOIN tickets t ON t.id = p.ticket_id
               WHERE t.work_no = ? AND p.kind = ? AND p.author_kind = 'supervisor' ORDER BY p.id`,
            )
            .all(workNo, kind) as unknown as Array<{ summary: string }>
        ).map((r) => r.summary);
      assert.ok(summaries(a, 'command').includes(`一時停止：${clipped}`));
      assert.ok(summaries(cancelTarget, 'command').includes(`取消し：${clipped}`));
      const note = noticeSummaries(env, cancelTarget, '監督の指令で取り消しました')[0] ?? '';
      assert.ok(note.includes(`（理由：${clipped}）`), note);
      assert.ok(!note.includes('あ'.repeat(201)));

      for (const kind of ['pause_command', 'cancel']) {
        const rec = env.hub.db.prepare('SELECT input_json FROM approval_records WHERE kind = ?').get(kind) as {
          input_json: string;
        };
        assert.equal((JSON.parse(rec.input_json) as { reason: string }).reason, longReason);
        assert.equal(longReason.length, 4000);
      }
      // 200字ちょうどの理由は切らない
      const exact = seedTicket(env, { state: 'building', lastSeq: 2 });
      accepted(await pause(env, exact, { reason: 'う'.repeat(200) }));
      assert.ok(summaries(exact, 'command').includes(`一時停止：${'う'.repeat(200)}`));
    } finally {
      await closeEnv(env);
    }
  });

  it('B-06: 3つの判子の二重押し・冪等キーの衝突・控えの応答では停止も予約も始めない', async () => {
    const env = await makeEnv();
    try {
      const { workNo, build } = await toBuilding(env);

      // 一時停止（キーP）。同じ入力の2回目は1回目と同じ応答
      const pInput = pauseInput(env, workNo, { key: 'b06_pause_key_01' });
      const p1 = await env.hub.stamps.submitPause(pInput, SESS);
      const p2 = await env.hub.stamps.submitPause(pInput, SESS);
      assert.deepEqual(p2, p1);
      accepted(p1);
      assert.equal(transitionCount(env, workNo, 20), 1);
      assert.equal(approvalCount(env, 'pause_command'), 1);
      const conflict = await env.hub.stamps.submitPause({ ...pInput, reason: '別の理由' }, SESS);
      assert.equal(conditionOf(conflict), 'idempotency_conflict');
      await env.hub.jobs.drainJobs();
      assert.equal(launchById(env, build.launchId).end_reason, 'killed');

      // 再開（キーR）
      const launchesBefore = launchesOf(env, workNo).length;
      const rInput = resumeInput(env, workNo, { key: 'b06_resume_key_01' });
      const r1 = await env.hub.stamps.submitResume(rInput, SESS);
      const r2 = await env.hub.stamps.submitResume(rInput, SESS);
      assert.deepEqual(r2, r1);
      accepted(r1);
      assert.equal(transitionCount(env, workNo, 22), 1);
      assert.equal(approvalCount(env, 'resume_command'), 1);
      assert.equal(
        conditionOf(
          await env.hub.stamps.submitResume(
            { ...rInput, shown_clones: [{ phase: 'build', dirty: true, untracked: false }] },
            SESS,
          ),
        ),
        'idempotency_conflict',
      );
      await env.hub.jobs.drainJobs();
      assert.equal(launchesOf(env, workNo).length, launchesBefore + 1);
      const newLaunch = launchesOf(env, workNo).at(-1);
      assert.ok(newLaunch !== undefined);
      assert.equal(newLaunch.ended_at, null);
      const newRec = env.launcher.launched.find((r) => r.launchId === newLaunch.id);
      assert.ok(newRec !== undefined);

      // 新しい起動が動いている間に、キーPの一時停止を同じ入力で送り直す
      const killsBefore = env.launcher.calls.filter((c) => c.op === 'killProcessGroup').length;
      const p3 = await env.hub.stamps.submitPause(pInput, SESS);
      assert.deepEqual(p3, p1);
      await env.hub.jobs.drainJobs();
      assert.equal(killCallsFor(env, newRec.pgid), 0);
      assert.equal(env.launcher.calls.filter((c) => c.op === 'killProcessGroup').length, killsBefore);
      assert.equal(launchById(env, newLaunch.id).ended_at, null);
      assert.equal(ticketOf(env, workNo).state, 'building');

      // 取消し（キーC）
      const cInput = cancelInput(env, workNo, { key: 'b06_cancel_key_01' });
      const c1 = await env.hub.stamps.submitCancel(cInput, SESS);
      const c2 = await env.hub.stamps.submitCancel(cInput, SESS);
      assert.deepEqual(c2, c1);
      accepted(c1);
      assert.equal(transitionCount(env, workNo, 24), 1);
      assert.equal(approvalCount(env, 'cancel'), 1);
      assert.equal(
        conditionOf(await env.hub.stamps.submitCancel({ ...cInput, reason: '別の理由' }, SESS)),
        'idempotency_conflict',
      );
      await env.hub.jobs.drainJobs();
      assert.equal(launchesOf(env, workNo).length, launchesBefore + 1);
    } finally {
      await closeEnv(env);
    }
  });

  it('B-06b: 再開の判子の段B（clone-status の問合せ）の間に取消しが確定すると、再開は state_not_paused で拒否される', async () => {
    const env = await makeEnv();
    try {
      const { workNo } = await toBuilding(env);
      accepted(await pause(env, workNo));
      await env.hub.jobs.drainJobs();
      const input = resumeInput(env, workNo);
      const launchesBefore = launchesOf(env, workNo).length;
      let armed = true;
      env.launcher.cloneStatusOverride = async () => {
        if (armed) {
          armed = false;
          accepted(await cancel(env, workNo));
        }
        return null;
      };
      const res = await env.hub.stamps.submitResume(input, SESS);
      assert.equal(conditionOf(res), 'state_not_paused');
      assert.equal(ticketOf(env, workNo).state, 'cancelled');
      assert.equal(transitionCount(env, workNo, 22), 0);
      await env.hub.jobs.drainJobs();
      assert.equal(launchesOf(env, workNo).length, launchesBefore);
    } finally {
      await closeEnv(env);
    }
  });
});

describe('Issue 28 B-07〜B-12: 再開の判子', () => {
  it('B-07: cli_failure で一時停止した製造中のチケットを再開し、新しい識別子・世代で製造が続く', async () => {
    const env = await makeEnv();
    try {
      const { workNo, build } = await toBuilding(env);
      const t0 = ticketOf(env, workNo);
      const assignee = env.hub.db
        .prepare('SELECT id FROM assignees WHERE slot_id = ?')
        .get(slotIdOf(env, workNo, 'build')) as { id: number };
      withImmediateTransaction(env.hub.db, () =>
        insertPost(env.hub.db, {
          ticketId: t0.id,
          kind: 'question',
          authorKind: 'assignee',
          authorRef: String(assignee.id),
          to: ['orchestrator'],
          summary: '回答のない質問',
          refs: [],
          at: env.clock.now(),
        }),
      );
      await finishLaunch(env, build, 1);
      const paused = ticketOf(env, workNo);
      assert.equal(paused.state, 'paused');
      assert.equal(paused.pause_reasons_json, '["cli_failure"]');
      const before = launchesOfPhase(env, workNo, 'build');

      const check = readOut(await env.hub.stamps.getStampCheck(workNo));
      const res = accepted(await resume(env, workNo, { clones: check.clones }));
      assert.equal(res.launch_scheduled, true);
      assert.equal(res.state, 'building');
      assert.equal(ticketOf(env, workNo).state, 'building');
      const trs = transitionsOf(env, workNo).filter((x) => x.transition_no === 22);
      assert.equal(trs.length, 1);
      assert.equal(trs[0]?.operation, 'stamp_resume');
      const rec = env.hub.db.prepare("SELECT input_json FROM approval_records WHERE kind = 'resume_command'").get() as {
        input_json: string;
      };
      const input = JSON.parse(rec.input_json) as { shown_clones: unknown; checked_clones: unknown };
      assert.ok(Array.isArray(input.shown_clones));
      assert.ok(Array.isArray(input.checked_clones));

      await env.hub.jobs.drainJobs();
      const after = launchesOfPhase(env, workNo, 'build');
      assert.equal(after.length, before.length + 1);
      const fresh = after.at(-1);
      const prev = before.at(-1);
      assert.ok(fresh !== undefined && prev !== undefined);
      assert.equal(fresh.purpose, 'work');
      assert.equal(fresh.generation, prev.generation + 1);
      assert.notEqual(fresh.token_hash, prev.token_hash);
      const notices = noticeSummaries(env, workNo, '監督の指令で再開しました');
      assert.equal(noticeCount(env, workNo, '監督の指令で再開しました'), 1);
      assert.ok(notices[0]?.includes('追跡済みファイルの未コミット差分'));
      assert.ok(notices[0]?.includes('引き継がれません'));
    } finally {
      await closeEnv(env);
    }
  });

  it('B-08: 設計承認待ちで一時停止して再開しても、起動は予約されない', async () => {
    const env = await makeEnv();
    try {
      const workNo = await toAwaitingApproval(env);
      assert.equal(ticketOf(env, workNo).state, 'awaiting_design_approval');
      accepted(await pause(env, workNo));
      await env.hub.jobs.drainJobs();
      const before = launchesOf(env, workNo).length;
      const res = accepted(await resumeWithCheck(env, workNo));
      assert.equal(res.state, 'awaiting_design_approval');
      assert.equal(res.launch_scheduled, false);
      await env.hub.jobs.drainJobs();
      assert.equal(launchesOf(env, workNo).length, before);
      assert.equal(ticketOf(env, workNo).state, 'awaiting_design_approval');
    } finally {
      await closeEnv(env);
    }
  });

  it('B-09: 検収の判定を受理した後（差し戻しの決定の前）に一時停止して再開しても、検収の起動は予約されない', async () => {
    const env = await makeEnv();
    try {
      const { workNo } = await toAccepting(env);
      await failVerdict(env, workNo);
      const t = ticketOf(env, workNo);
      assert.equal(t.state, 'accepting');
      const acceptBefore = launchesOfPhase(env, workNo, 'accept').length;

      // 判定の時刻が accepting へ入った遷移と同じ時刻でも、現在の番で受理済みと見る
      const row = env.hub.db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.id);
      const slot = { id: slotIdOf(env, workNo, 'accept'), phase: 'accept' as const };
      const arrived = env.hub.db
        .prepare("SELECT MAX(at) AS at FROM transitions WHERE ticket_id = ? AND to_state = 'accepting'")
        .get(t.id) as { at: string };
      env.hub.db.prepare("UPDATE deliveries SET at = ? WHERE ticket_id = ? AND kind = 'verdict'").run(arrived.at, t.id);
      assert.equal(slotDeliveredInCurrentTurn(env.hub.db, row as never, slot), true);

      accepted(await pause(env, workNo));
      await env.hub.jobs.drainJobs();
      const res = accepted(await resumeWithCheck(env, workNo));
      assert.equal(res.state, 'accepting');
      assert.equal(res.launch_scheduled, false);
      await env.hub.jobs.drainJobs();
      assert.equal(launchesOfPhase(env, workNo, 'accept').length, acceptBefore);
    } finally {
      await closeEnv(env);
    }
  });

  it('B-10: 再開の拒否の条件名と、表の順の先のものが選ばれること', async () => {
    const env = await makeEnv();
    try {
      const building = seedTicket(env, { state: 'building', lastSeq: 3 });
      assert.equal(conditionOf(await resume(env, building)), 'state_not_paused');
      // 一時停止でなく通番も古い入力では、表の順の先のもの
      assert.equal(conditionOf(await resume(env, building, { seq: 1 })), 'state_not_paused');

      const paused = seedTicket(env, { state: 'paused', pausedFrom: 'building', reasons: ['supervisor'], lastSeq: 3 });
      assert.equal(conditionOf(await resume(env, paused, { seq: 1 })), 'shown_target_stale');

      const unresolved = seedTicket(env, {
        state: 'paused',
        pausedFrom: 'building',
        reasons: ['cli_failure', 'quota'],
        lastSeq: 3,
      });
      assert.equal(conditionOf(await resume(env, unresolved)), 'pause_reason_unresolved');
      const logRow = env.hub.db
        .prepare(
          "SELECT detail FROM operation_log WHERE operation = 'stamp_resume' AND detail LIKE '%pause_reason_unresolved%' ORDER BY id DESC LIMIT 1",
        )
        .get() as { detail: string };
      assert.deepEqual((JSON.parse(logRow.detail) as { reasons: string[] }).reasons, ['cli_failure', 'quota']);
      const unresolvedRes = await resume(env, unresolved);
      assert.equal(unresolvedRes.outcome, 'rejected');
      if (unresolvedRes.outcome === 'rejected') assert.ok(unresolvedRes.rejection.message.includes('quota'));

      const noOrigin = seedTicket(env, { state: 'paused', pausedFrom: null, reasons: ['supervisor'], lastSeq: 3 });
      assert.equal(conditionOf(await resume(env, noOrigin)), 'paused_from_missing');

      // 未終了の起動がある
      const { workNo } = await toBuilding(env);
      env.hub.db
        .prepare(
          "UPDATE tickets SET state = 'paused', paused_from_state = 'building', pause_reasons_json = '[\"supervisor\"]' WHERE work_no = ?",
        )
        .run(workNo);
      assert.equal(conditionOf(await resume(env, workNo)), 'launch_still_running');
    } finally {
      await closeEnv(env);
    }
  });

  it('B-11: 再開の成立の後の別の冪等キーの再開は state_not_paused（遷移も起動も増えない）', async () => {
    const env = await makeEnv();
    try {
      const { workNo } = await toBuilding(env);
      accepted(await pause(env, workNo));
      await env.hub.jobs.drainJobs();
      const before = launchesOf(env, workNo).length;
      accepted(await resumeWithCheck(env, workNo));
      const trs = transitionCount(env, workNo, 22);
      assert.equal(
        conditionOf(await resume(env, workNo, { seq: ticketOf(env, workNo).last_transition_seq })),
        'state_not_paused',
      );
      await env.hub.jobs.drainJobs();
      assert.equal(transitionCount(env, workNo, 22), 1);
      assert.equal(trs, 1);
      assert.equal(launchesOf(env, workNo).length, before + 1);
    } finally {
      await closeEnv(env);
    }
  });

  it('B-12: 作業クローンの追跡済みファイルの未コミット差分（あり・なし・不明）が、画面の確かめ・承認記録・通知で一致する', async () => {
    const variants: Array<{ name: string; word: string; dirty: boolean | null }> = [
      { name: 'あり', word: 'あり', dirty: true },
      { name: 'なし', word: 'なし', dirty: false },
      { name: '失敗', word: '不明', dirty: null },
    ];
    for (const v of variants) {
      const env = await makeEnv();
      try {
        const { workNo, build } = await toBuilding(env);
        if (v.dirty === null) {
          env.launcher.cloneStatusOverride = async () => ({
            ok: false,
            error: { code: 'internal', message: '試験用の失敗' },
          });
        } else {
          const st = env.launcher.clones.get(build.clonePath);
          assert.ok(st !== undefined);
          st.dirty = v.dirty;
        }
        accepted(await pause(env, workNo));
        await env.hub.jobs.drainJobs();

        const check = readOut(await env.hub.stamps.getStampCheck(workNo));
        const buildView = check.clones.find((c) => c.phase === 'build');
        assert.equal(buildView?.dirty, v.dirty, v.name);
        // クローンの行がない枠（検収）は null
        assert.equal(check.clones.find((c) => c.phase === 'accept')?.dirty, null);
        assert.equal(check.state, 'paused');
        assert.equal(check.paused_from_state, 'building');
        assert.deepEqual(check.pause_reasons, ['supervisor']);
        assert.equal(check.frozen, false);

        // 画面に出した値（shown_clones）を、問い合わせた値と違えて渡す
        const shown = check.clones.map((c) => ({ ...c, dirty: c.dirty !== true }));
        accepted(await resume(env, workNo, { clones: shown }));
        await env.hub.jobs.drainJobs();
        const rec = env.hub.db
          .prepare("SELECT input_json FROM approval_records WHERE kind = 'resume_command'")
          .get() as { input_json: string };
        const input = JSON.parse(rec.input_json) as {
          shown_clones: Array<{ phase: string; dirty: boolean | null }>;
          checked_clones: Array<{ phase: string; dirty: boolean | null }>;
        };
        assert.equal(input.checked_clones.find((c) => c.phase === 'build')?.dirty, v.dirty, v.name);
        assert.notEqual(input.shown_clones.find((c) => c.phase === 'build')?.dirty, v.dirty, v.name);
        const summary = noticeSummaries(env, workNo, '監督の指令で再開しました')[0] ?? '';
        assert.ok(summary.includes(`追跡済みファイルの未コミット差分：`), summary);
        assert.ok(summary.includes(`製造の枠：追跡済みファイルの未コミット差分：${v.word}`), `${v.name}: ${summary}`);
        // 宛先は統括担当と監督の両方
        assert.equal(noticeCount(env, workNo, '監督の指令で再開しました'), 1, v.name);
      } finally {
        await closeEnv(env);
      }
    }
  });
});

describe('Issue 28 B-13〜B-14: 取消しの判子', () => {
  it('B-13: 製造中の取消しで起動が止まり、作業クローンは破棄される（台帳の行は残る）。一時停止中のチケットにも成立する', async () => {
    const env = await makeEnv();
    try {
      const { workNo, build } = await toBuilding(env);
      const launchesBefore = launchesOf(env, workNo).length;
      const cloneRowsBefore = (env.hub.db.prepare('SELECT COUNT(*) AS n FROM clones').get() as { n: number }).n;
      assert.ok(cloneRowsBefore > 0);
      const res = accepted(await cancel(env, workNo));
      assert.equal(res.state, 'cancelled');
      assert.deepEqual(res.stopping_launch_ids, [build.launchId]);
      assert.equal(ticketOf(env, workNo).state, 'cancelled');
      const trs = transitionsOf(env, workNo).filter((x) => x.transition_no === 24);
      assert.equal(trs.length, 1);
      assert.equal(trs[0]?.operation, 'stamp_cancel');
      assert.equal(approvalCount(env, 'cancel'), 1);
      await env.hub.jobs.drainJobs();
      assert.equal(launchById(env, build.launchId).end_reason, 'killed');
      // Issue 51 の 2.6：担当の終了の後に作業クローンは破棄される。台帳の行は消えない（行の数が変わらず、どれも discarded）
      assert.equal((env.hub.db.prepare('SELECT COUNT(*) AS n FROM clones').get() as { n: number }).n, cloneRowsBefore);
      assert.equal(
        (env.hub.db.prepare("SELECT COUNT(*) AS n FROM clones WHERE status = 'discarded'").get() as { n: number }).n,
        cloneRowsBefore,
      );
      assert.equal(noticeCount(env, workNo, '監督の指令で取り消しました'), 1);
      assert.ok(
        noticeSummaries(env, workNo, '監督の指令で取り消しました')[0]?.includes('追跡済みファイルの未コミット差分'),
      );
      assert.ok(noticeSummaries(env, workNo, '監督の指令で取り消しました')[0]?.includes('未追跡のファイル'));
      assert.equal(launchesOf(env, workNo).length, launchesBefore);
    } finally {
      await closeEnv(env);
    }

    const env2 = await makeEnv();
    try {
      const { workNo } = await toBuilding(env2);
      accepted(await pause(env2, workNo));
      await env2.hub.jobs.drainJobs();
      assert.equal(ticketOf(env2, workNo).state, 'paused');
      accepted(await cancel(env2, workNo));
      assert.equal(ticketOf(env2, workNo).state, 'cancelled');
      assert.equal(ticketOf(env2, workNo).paused_from_state, null);
    } finally {
      await closeEnv(env2);
    }
  });

  it('B-14: 取消しの拒否の条件名', async () => {
    const env = await makeEnv();
    try {
      const cancelled = seedTicket(env, { state: 'cancelled', lastSeq: 2 });
      const building = seedTicket(env, { state: 'building', lastSeq: 2 });
      assert.equal(conditionOf(await cancel(env, cancelled)), 'ticket_terminal');
      assert.equal(conditionOf(await cancel(env, building, { reason: '' })), 'invalid_cancel_input');
      assert.equal(conditionOf(await cancel(env, building, { seq: 1 })), 'shown_target_stale');
      assert.equal(ticketOf(env, building).state, 'building');
      assert.equal(approvalCount(env, 'cancel'), 0);
    } finally {
      await closeEnv(env);
    }
  });
});

describe('Issue 28 B-15〜B-16: 作業クローンの作成の拒否での一時停止', () => {
  for (const phase of ['build', 'design'] as const) {
    it(`B-15: 状態遷移による予約（${phase}）で作成が拒否されると一時停止になり、片付けの後の再開でやり直せる`, async () => {
      const env = await makeEnv();
      try {
        const workNo = await openTicket(env);
        const state = phase === 'design' ? 'opened' : 'building';
        if (phase === 'design') {
          // 設計の枠は、新しい台帳では枠 1。作成は「既に存在」で拒否される
          env.launcher.refuseCreateClone = true;
          await proposeRoster(env, workNo);
          assert.equal(slotIdOf(env, workNo, 'design'), 1);
        } else {
          await proposeRoster(env, workNo);
          await deliverDesign(env, workNo);
          env.launcher.refuseCreateClone = true;
          await approveDesign(env, workNo);
        }
        const slotPhase = phase;
        assert.equal(launchesOfPhase(env, workNo, slotPhase).length, phase === 'design' ? 0 : 0);
        // ① 一時停止
        const t1 = ticketOf(env, workNo);
        assert.equal(t1.state, 'paused');
        assert.equal(t1.paused_from_state, state);
        assert.equal(t1.pause_reasons_json, '["cli_failure"]');
        assert.equal(transitionCount(env, workNo, 20, 'hub_pause'), 1);
        assert.equal(noticeCount(env, workNo, 'チケットを一時停止しました（理由：cli_failure'), 1);
        const failedPath = env.launcher.calls.filter((c) => c.op === 'createClone').at(-1)?.detail?.clone_path;

        // ② 拒否が続いたまま再開すると、（別の名前で）もう一度拒否され、一時停止に戻る
        const res2 = accepted(await resumeWithCheck(env, workNo));
        assert.equal(res2.launch_scheduled, true);
        await env.hub.jobs.drainJobs();
        const t2 = ticketOf(env, workNo);
        assert.equal(t2.state, 'paused');
        assert.equal(t2.pause_reasons_json, '["cli_failure"]');
        assert.equal(launchesOfPhase(env, workNo, slotPhase).length, 0);
        // Issue 51 の 2.3 の 1：名前は試みのたびに変わる（前の試みの場所とは重ならない）
        assert.notEqual(
          env.launcher.calls.filter((c) => c.op === 'createClone').at(-1)?.detail?.clone_path,
          failedPath,
        );
        assert.equal(
          (env.hub.db.prepare("SELECT COUNT(*) AS n FROM clones WHERE status = 'create_failed'").get() as { n: number })
            .n,
          2,
        );
        assert.equal(transitionCount(env, workNo, 20, 'hub_pause'), 2);

        // ③ 拒否が解けた後に再開すると、ハブ機の片付けなしに、起動記録ができる
        env.launcher.refuseCreateClone = false;
        const res3 = accepted(await resumeWithCheck(env, workNo));
        assert.equal(res3.launch_scheduled, true);
        await env.hub.jobs.drainJobs();
        assert.equal(ticketOf(env, workNo).state, state);
        assert.equal(launchesOfPhase(env, workNo, slotPhase).length, 1);
      } finally {
        await closeEnv(env);
      }
    });
  }

  it('B-15b: 起こす仕事の予約（回答の起動）で作成が拒否されても、チケットは止めず、通知が1件だけ残る', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      const state = ticketOf(env, workNo).state;
      env.launcher.createClone = async () => ({ ok: false, error: { code: 'internal', message: '試験用の失敗' } });
      const post = await callMcpTool(env.orch.client, 'post_message', {
        idempotency_key: key(env, 'msg'),
        work_no: workNo,
        kind: 'question',
        to: ['design'],
        summary: '質問',
      });
      assert.equal(post.outcome, 'accepted');
      await env.hub.jobs.drainJobs();
      assert.equal(ticketOf(env, workNo).state, state);
      assert.equal(transitionCount(env, workNo, 20), 0);
      const matched = noticeSummaries(env, workNo, '作業クローンの作成に失敗したため');
      assert.equal(matched.length, 1);
      assert.ok(!matched[0]?.includes('チケットを一時停止しました'));
      // 宛先は統括担当と監督の両方
      assert.equal(noticeCount(env, workNo, '作業クローンの作成に失敗したため'), 1);
    } finally {
      await closeEnv(env);
    }
  });

  it('B-16: 作成した先頭が違う（clone_head_mismatch）ときも、B-15 の①と同じ結果になる', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      env.launcher.createCloneHeadOverride = '9'.repeat(40);
      await approveDesign(env, workNo);
      const t = ticketOf(env, workNo);
      assert.equal(t.state, 'paused');
      assert.equal(t.paused_from_state, 'building');
      assert.equal(t.pause_reasons_json, '["cli_failure"]');
      assert.equal(launchesOfPhase(env, workNo, 'build').length, 0);
      assert.equal(transitionCount(env, workNo, 20, 'hub_pause'), 1);
      const matched = noticeSummaries(env, workNo, 'チケットを一時停止しました（理由：cli_failure');
      assert.equal(matched.length, 1);
      assert.ok(matched[0]?.includes('clone_head_mismatch'));
      // 宛先は統括担当と監督の両方
      assert.equal(noticeCount(env, workNo, 'チケットを一時停止しました（理由：cli_failure'), 1);
    } finally {
      await closeEnv(env);
    }
  });
});

describe('Issue 28 B-17: 納品の後処理の途中での一時停止', () => {
  it('B-17: 作業ブランチの更新の完了を止めている間に一時停止すると、後処理の間は再開が拒否され、後処理は状態を進めない', async () => {
    const env = await makeEnv();
    try {
      const { workNo } = await toBuilding(env);
      let release: () => void = () => undefined;
      env.git.advanceWorkBranchGate = new Promise<void>((r) => {
        release = r;
      });
      const build = await submitBuild(env, workNo);
      await waitUntil(() =>
        env.git.calls.some((c) => c.op === 'advanceWorkBranch' && c.commit === COMMIT_BUILD_1_DELIV),
      );
      assert.equal(ticketOf(env, workNo).state, 'accepting');
      accepted(await pause(env, workNo));
      assert.equal(conditionOf(await resume(env, workNo)), 'stop_in_progress');
      const trsAfterPause = allTransitionCount(env);
      const launchesAfterPause = launchesOf(env, workNo).length;

      release();
      env.git.advanceWorkBranchGate = null;
      await env.hub.jobs.drainJobs();
      await waitEnded(env, build.launchId);
      assert.equal(ticketOf(env, workNo).state, 'paused');
      assert.equal(allTransitionCount(env), trsAfterPause);
      assert.equal(launchesOf(env, workNo).length, launchesAfterPause);

      const res = accepted(await resumeWithCheck(env, workNo));
      assert.equal(res.state, 'accepting');
      // 2.7 の 6・7：一時停止中に止めて待っていた検査が先に行われるため、再開時点では起動予約なし（検査完了後に検収枠が起動される）
      assert.equal(res.launch_scheduled, false);
      await env.hub.jobs.drainJobs();
      assert.equal(launchesOfPhase(env, workNo, 'accept').length, 1);
    } finally {
      await closeEnv(env);
    }
  });

  it('B-17b: 作業ブランチの更新の失敗・検査の状態に応じて、再開の判子の順12・13 の条件名と後処理の再開で動作する', async () => {
    // ① 進行中の作業ブランチ更新は branch_update_unfinished で拒否され、新版の更新失敗は再開してやり直せる（2.7）
    {
      const env = await makeEnv();
      try {
        const { workNo } = await toBuilding(env);
        env.git.failAdvanceBranch = true;
        const build = await submitBuild(env, workNo);
        await env.hub.jobs.drainJobs();
        await waitEnded(env, build.launchId);
        // 2.7：advanceWorkBranch 失敗により No.20 で自動一時停止している
        const tAfterFail = ticketOf(env, workNo);
        assert.equal(tAfterFail.state, 'paused');
        assert.equal(tAfterFail.paused_from_state, 'accepting');

        // 旧版相当（delivery_followup ログがない状態）では branch_update_unfinished で拒否される
        const deliv = env.hub.db
          .prepare(
            "SELECT id, delivery_commit FROM deliveries WHERE ticket_id = ? AND phase = 'build' ORDER BY id DESC LIMIT 1",
          )
          .get(tAfterFail.id) as { id: number; delivery_commit: string };
        env.hub.db
          .prepare("DELETE FROM operation_log WHERE operation = 'delivery_followup' AND target = ?")
          .run(`delivery:${deliv.id}`);
        assert.equal(conditionOf(await resume(env, workNo)), 'branch_update_unfinished');
      } finally {
        await closeEnv(env);
      }
    }
    // ② 終わっていない検査が残った台帳でハブを起動し直した
    {
      const env = await makeEnv({
        dbPath: path.join(mkdtempSync(path.join(os.tmpdir(), 'noraneko-i28-db-')), 'ledger.db'),
      });
      let env2: Env | null = null;
      try {
        const { workNo } = await toAccepting(env);
        accepted(await pause(env, workNo));
        await env.hub.jobs.drainJobs();
        const t = ticketOf(env, workNo);
        const deliv = env.hub.db
          .prepare(
            "SELECT id, delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'build'",
          )
          .get(t.id) as { id: number; delivery_commit: string };
        env.hub.db
          .prepare(
            "INSERT INTO check_runs (ticket_id, target_commit, os_user, all_required_ok, started_at, ended_at, delivery_id) VALUES (?, ?, 'noraneko-worker', NULL, ?, NULL, ?)",
          )
          .run(t.id, deliv.delivery_commit, env.clock.now(), deliv.id);
        await closeEnv(env, false);
        env2 = await makeEnv({
          tmpDir: env.tmpDir,
          dbPath: env.dbPath,
          clockStart: '2026-12-10T00:00:00.000Z',
          carry: env,
          keyBase: 1000,
        });
        assert.equal(conditionOf(await resume(env2, workNo)), 'checks_unfinished');
      } finally {
        if (env2 !== null) await closeEnv(env2, false);
        rmSync(env.tmpDir, { recursive: true, force: true });
        rmSync(path.dirname(env.dbPath), { recursive: true, force: true });
      }
    }
    // ③〜⑤ 旧版（delivery_followup なし）の検査の結果と、検査不合格での再開
    {
      const env = await makeEnv();
      try {
        const { workNo } = await toAccepting(env);
        accepted(await pause(env, workNo));
        await env.hub.jobs.drainJobs();
        const t = ticketOf(env, workNo);
        const deliv = env.hub.db
          .prepare(
            "SELECT id, delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'build'",
          )
          .get(t.id) as { id: number; delivery_commit: string };
        const target = deliv.delivery_commit;
        // 旧版としての検査結果判定を検証するため、delivery_followup と delivery_id を旧版の形にする
        env.hub.db
          .prepare("DELETE FROM operation_log WHERE operation = 'delivery_followup' AND target = ?")
          .run(`delivery:${deliv.id}`);
        env.hub.db.prepare('UPDATE check_runs SET delivery_id = NULL WHERE ticket_id = ?').run(t.id);
        // ③ 検査の基盤の失敗（ended_at あり、all_required_ok が NULL）
        env.hub.db.prepare('UPDATE check_runs SET all_required_ok = NULL WHERE ticket_id = ?').run(t.id);
        assert.equal(conditionOf(await resume(env, workNo)), 'checks_unfinished');
        // ④ その版の検査がない
        env.hub.db.prepare('DELETE FROM check_items').run();
        env.hub.db.prepare('DELETE FROM check_runs WHERE ticket_id = ?').run(t.id);
        assert.equal(conditionOf(await resume(env, workNo)), 'checks_unfinished');
        // ⑤ 検査が不合格（all_required_ok = 0）は通す
        env.hub.db
          .prepare(
            "INSERT INTO check_runs (ticket_id, target_commit, os_user, all_required_ok, started_at, ended_at) VALUES (?, ?, 'noraneko-worker', 0, ?, ?)",
          )
          .run(t.id, target, env.clock.now(), env.clock.now());
        const res = accepted(await resume(env, workNo));
        assert.equal(res.state, 'accepting');
        await env.hub.jobs.drainJobs();
      } finally {
        await closeEnv(env);
      }
    }
  });
});

describe('Issue 28 B-18: 統括からは使えない', () => {
  it('B-18: 統括の道具の一覧に再開・一時停止・取消しがなく、統括の識別子で判子の API は使えない', async () => {
    const env = await makeEnv();
    const handle = await startStampUi({ port: 0, passphrase: 'test-passphrase-i28', stampService: env.hub.stamps });
    try {
      const tools = await env.orch.client.request({ method: 'tools/list', params: {} }, ListToolsResultSchema);
      const names = tools.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'decide_return',
        'declare_mergeable',
        'get_board',
        'post_contract',
        'post_message',
        'propose_roster',
        'read_deliverable',
        'submit_approval_request',
        'wait_for_event',
      ]);
      assert.equal(names.length, 9);
      for (const n of names) {
        assert.ok(!/resume|pause|cancel/.test(n), n);
      }

      const workNo = seedTicket(env, { state: 'building', lastSeq: 2 });
      const send = (p: string, body: unknown) =>
        new Promise<number>((resolve, reject) => {
          const data = JSON.stringify(body);
          const req = httpRequest(
            {
              hostname: '127.0.0.1',
              port: handle.port,
              method: 'POST',
              path: p,
              headers: {
                Host: `127.0.0.1:${handle.port}`,
                Origin: handle.origin,
                Authorization: `Bearer ${env.orchToken}`,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(data),
              },
            },
            (res) => {
              res.resume();
              res.on('end', () => resolve(res.statusCode ?? 0));
            },
          );
          req.on('error', reject);
          req.end(data);
        });
      const before = allTransitionCount(env);
      assert.equal(
        await send('/api/stamps/cancel', {
          idempotency_key: 'b18_cancel_key_01',
          work_no: workNo,
          shown_target: { state: 'building', last_transition_seq: 2 },
          reason: '統括からの取消し',
          shown_clones: [],
        }),
        401,
      );
      assert.equal(
        await send('/api/stamps/pause', {
          idempotency_key: 'b18_pause_key_01',
          work_no: workNo,
          shown_target: { state: 'building', last_transition_seq: 2 },
          reason: '統括からの一時停止',
        }),
        401,
      );
      assert.equal(
        await send('/api/stamps/resume', {
          idempotency_key: 'b18_resume_key_01',
          work_no: workNo,
          shown_target: { state: 'paused', last_transition_seq: 2 },
          shown_clones: [],
        }),
        401,
      );
      assert.equal(ticketOf(env, workNo).state, 'building');
      assert.equal(allTransitionCount(env), before);
    } finally {
      await handle.close();
      await closeEnv(env);
    }
  });
});

// ---- ハブの再起動の後（質問5 B） ----

interface Restartable {
  env: Env;
  dir: string;
}

async function makeRestartable(): Promise<Restartable> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-i28-db-'));
  const env = await makeEnv({ dbPath: path.join(dir, 'ledger.db') });
  return { env, dir };
}

async function restart(prev: Env, n: number): Promise<Env> {
  return await makeEnv({
    tmpDir: prev.tmpDir,
    dbPath: prev.dbPath,
    clockStart: `2026-12-${String(10 + n).padStart(2, '0')}T00:00:00.000Z`,
    carry: prev,
    keyBase: n * 1000,
  });
}

async function orchQuestion(env: Env, workNo: WorkNo) {
  return await callMcpTool(env.orch.client, 'post_message', {
    idempotency_key: key(env, 'oq'),
    work_no: workNo,
    kind: 'question',
    to: ['design'],
    summary: '再起動の後の投稿',
  });
}

describe('Issue 28 B-19〜B-21: ハブの再起動の後（Issue 50 の凍結撤去・回復）', () => {
  it('B-19: 再起動で凍結は起きず、一時停止中の X も起動中の Y（hub_restart）も frozen は偽で継続できる', async () => {
    const { env: env1, dir } = await makeRestartable();
    let env2: Env | null = null;
    let env3: Env | null = null;
    try {
      const x = await toBuilding(env1);
      await finishLaunch(env1, x.build, 1);
      assert.equal(ticketOf(env1, x.workNo).state, 'paused');
      const y = await toBuilding(env1);
      await closeEnv(env1, false);

      env2 = await restart(env1, 1);
      // 凍結は撤去され、frozen は常に false
      const detailX = readOut(await env2.hub.stamps.getTicket(x.workNo));
      assert.equal(detailX.frozen, false);
      assert.deepEqual(detailX.pause, { paused_from_state: 'building', reasons: ['cli_failure'] });
      const res = accepted(await resumeWithCheck(env2, x.workNo));
      assert.equal(res.launch_scheduled, true);
      await env2.hub.jobs.drainJobs();
      const launchesOfX = launchesOfPhase(env2, x.workNo, 'build');
      assert.equal(launchesOfX.length, 2);
      const rec = env2.launcher.launched.at(-1);
      assert.ok(rec !== undefined);
      const detailAfter = readOut(await env2.hub.stamps.getTicket(x.workNo));
      assert.equal(detailAfter.frozen, false);
      assert.equal(detailAfter.pause, null);

      // 再開した X の起動の識別子では、凍結で拒否されない
      const conn = await connectInMemoryMcp(env2.hub, rec.token, env2.orchToken);
      try {
        const post = await callMcpTool(conn.client, 'post_message', {
          idempotency_key: key(env2, 'bq'),
          kind: 'question',
          to: ['orchestrator'],
          summary: '再開の後の質問',
        });
        if (post.outcome === 'rejected') {
          assert.notEqual(post.rejection.condition, 'existing_ticket_frozen');
        }
      } finally {
        await conn.close();
      }
      // 正常終了後（起動終了済み）の Y は一時停止にならず、凍結（frozen）もされずに building のまま継続できる
      const yDetail = readOut(await env2.hub.stamps.getTicket(y.workNo));
      assert.equal(yDetail.frozen, false);
      assert.equal(yDetail.pause, null);
      assert.equal(ticketOf(env2, y.workNo).state, 'building');
      const yPost = await orchQuestion(env2, y.workNo);
      assert.equal(yPost.outcome, 'accepted');

      // もう一度起動し直しても、frozen は false のままで凍結拒否されない
      await closeEnv(env2, false);
      env3 = await restart(env2, 2);
      assert.equal(readOut(await env3.hub.stamps.getTicket(x.workNo)).frozen, false);
      const xPost = await orchQuestion(env3, x.workNo);
      assert.equal(xPost.outcome, 'accepted');
    } finally {
      if (env3 !== null) await closeEnv(env3, false);
      rmSync(env1.tmpDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('B-20: 再起動の前の起動あり製造中チケットは hub_restart で一時停止し、未確認時は取消し、確認後に再開が通る', async () => {
    const { env: env1, dir } = await makeRestartable();
    let env2: Env | null = null;
    try {
      const y = await toBuilding(env1);
      // 起動が終わらないまま（hub.close による正常終了なし）別プロセスとして再起動を模擬
      env2 = await restart(env1, 1);
      assert.equal(ticketOf(env2, y.workNo).state, 'paused');
      assert.deepEqual(JSON.parse(ticketOf(env2, y.workNo).pause_reasons_json), ['hub_restart']);
      assert.equal(conditionOf(await resume(env2, y.workNo)), 'slot_end_unconfirmed');
      const res = accepted(await cancel(env2, y.workNo));
      assert.equal(res.state, 'cancelled');
      assert.equal(ticketOf(env2, y.workNo).state, 'cancelled');
    } finally {
      if (env2 !== null) await closeEnv(env2, false);
      await closeEnv(env1, false);
      rmSync(env1.tmpDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('B-21: ハブの起動のときに終了を確かめられなかった起動があるチケットは、終了確認まで再開を slot_end_unconfirmed で拒否し、取消しは通る', async () => {
    const bootCloseCount = (env: Env) => opLogCount(env, 'boot_close_launch', 'accepted');
    const downgradeToV2 = (db: Env['hub']['db']) => {
      db.exec(`
        PRAGMA foreign_keys = OFF;
        DROP TABLE IF EXISTS launch_reservations;
        DROP TABLE IF EXISTS launch_end_unconfirmed;
        DROP TABLE IF EXISTS hub_runs;
        DROP TABLE IF EXISTS check_runs;
        CREATE TABLE check_runs (
          id              INTEGER PRIMARY KEY,
          ticket_id       INTEGER NOT NULL REFERENCES tickets(id),
          target_commit   TEXT NOT NULL,
          os_user         TEXT NOT NULL,
          all_required_ok INTEGER CHECK (all_required_ok IN (0, 1)),
          started_at      TEXT NOT NULL,
          ended_at        TEXT
        ) STRICT;
        UPDATE launches SET clone_id = (
          SELECT MAX(c2.id) FROM clones c2 WHERE c2.slot_id = (SELECT c1.slot_id FROM clones c1 WHERE c1.id = launches.clone_id)
        );
        CREATE TABLE clones_keep AS
          SELECT id, slot_id, path, owner_user, base_commit, COALESCE(created_at, requested_at) AS created_at, discarded_at
          FROM clones WHERE id IN (SELECT MAX(id) FROM clones GROUP BY slot_id);
        DROP TABLE clones;
        ${CLONES_V3_DDL}
        INSERT INTO clones SELECT * FROM clones_keep;
        DROP TABLE clones_keep;
        PRAGMA user_version = 2;
        PRAGMA foreign_keys = ON;
      `);
    };

    // ① 一時停止の判子 → 終了を確かめられない → 再起動
    {
      const { env: env1, dir } = await makeRestartable();
      let env2: Env | null = null;
      let env3: Env | null = null;
      try {
        const { workNo, build } = await toBuilding(env1);
        env1.launcher.killRemaining = 1;
        accepted(await pause(env1, workNo));
        await env1.hub.jobs.drainJobs();
        const l = launchById(env1, build.launchId);
        // 2.3：kill 失敗時点で即座に終了記録が閉じられ、launch_end_unconfirmed に残る
        assert.notEqual(l.ended_at, null);
        assert.equal(l.end_reason, 'killed');
        assert.equal(l.revoke_reason, 'killed');
        // 明示停止の失敗はその場で閉じて記録済み。再起動の前後で、この起動の boot_close_launch は増えない
        const bootCloseOfLaunch = (e: Env) =>
          (
            e.hub.db
              .prepare("SELECT COUNT(*) AS n FROM operation_log WHERE operation = 'boot_close_launch' AND target = ?")
              .get(`launch:${build.launchId}`) as { n: number }
          ).n;
        const unconfirmedOfLaunch = (e: Env) =>
          e.hub.db
            .prepare('SELECT reason, detected_at, remaining_count FROM launch_end_unconfirmed WHERE launch_id = ?')
            .all(build.launchId);
        assert.equal(bootCloseOfLaunch(env1), 0);
        const unconfirmedBefore = unconfirmedOfLaunch(env1);
        assert.equal(unconfirmedBefore.length, 1);

        // 終了未確認のまま再起動しても、launch_end_unconfirmed が残り、再開は slot_end_unconfirmed で拒否される
        env2 = await restart(env1, 1);
        assert.equal(conditionOf(await resume(env2, workNo)), 'slot_end_unconfirmed');
        assert.equal(bootCloseOfLaunch(env2), 0, '1回目の再起動で boot_close_launch が増えない');
        assert.deepEqual(unconfirmedOfLaunch(env2), unconfirmedBefore, '停止失敗の記録が維持される');
        await closeEnv(env2, false);
        env2 = null;

        env3 = await restart(env1, 2);
        assert.equal(bootCloseOfLaunch(env3), 0, '2回目の再起動でも増えない');
        assert.deepEqual(unconfirmedOfLaunch(env3), unconfirmedBefore);
        const cachedBefore = cachedOpLogCount(env3);
        assert.equal(conditionOf(await resume(env3, workNo)), 'slot_end_unconfirmed');
        // 控えの応答ではなく、新しい判定で拒否されている（冪等キーが env2 と重なっていない）
        assert.equal(cachedOpLogCount(env3), cachedBefore);
        accepted(await cancel(env3, workNo));
        assert.equal(ticketOf(env3, workNo).state, 'cancelled');
      } finally {
        if (env3 !== null) await closeEnv(env3, false);
        if (env2 !== null) await closeEnv(env2, false);
        await closeEnv(env1, false);
        rmSync(env1.tmpDir, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // ② 判子を経ずに、未失効・未終了の起動記録を持つ一時停止中のチケット（hub_restart の通知が取消しで出る）
    {
      const { env: env1, dir } = await makeRestartable();
      let env2: Env | null = null;
      try {
        const { workNo, build } = await toBuilding(env1);
        env1.hub.db
          .prepare(
            "UPDATE tickets SET state = 'paused', paused_from_state = 'building', pause_reasons_json = '[\"cli_failure\"]' WHERE work_no = ?",
          )
          .run(workNo);
        env2 = await restart(env1, 1);
        assert.equal(bootCloseCount(env2), 1);
        assert.equal(conditionOf(await resume(env2, workNo)), 'slot_end_unconfirmed');
        // 確認前は取消しが通り、再起動で閉じられた起動の案内が出る（確認後に再開できるケースは下の④でも確認）
        const bootRow = env2.hub.db
          .prepare('SELECT reason FROM launch_end_unconfirmed WHERE launch_id = ?')
          .get(build.launchId) as { reason: string };
        assert.equal(bootRow.reason, 'hub_restart');
        const cRes = confirmProcessEnded(env2.hub.db, {
          target: { kind: 'launch', launchId: build.launchId },
          confirmedByUid: 1000,
          now: env2.clock.now(),
        });
        assert.equal(cRes.ok, true);
        const res = accepted(await resumeWithCheck(env2, workNo));
        assert.equal(res.state, 'building');
      } finally {
        if (env2 !== null) await closeEnv(env2, false);
        await closeEnv(env1, false);
        rmSync(env1.tmpDir, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // ②b boot_close_launch されたチケットをそのまま取り消すと、ハブ機で確認するよう通知が出る
    {
      const { env: env1, dir } = await makeRestartable();
      let env2: Env | null = null;
      try {
        const { workNo } = await toBuilding(env1);
        env2 = await restart(env1, 1);
        assert.equal(bootCloseCount(env2), 1);
        accepted(await cancel(env2, workNo));
        assert.ok(noticeSummaries(env2, workNo, '監督の指令で取り消しました')[0]?.includes('ハブからは止められません'));
      } finally {
        if (env2 !== null) await closeEnv(env2, false);
        await closeEnv(env1, false);
        rmSync(env1.tmpDir, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // ③ 前の版（v2）のハブが閉じた形（操作記録なし）を v3 へ移行した場合
    {
      const { env: env1, dir } = await makeRestartable();
      let env2: Env | null = null;
      try {
        const { workNo, build } = await toBuilding(env1);
        await finishLaunch(env1, build, 1);
        assert.equal(ticketOf(env1, workNo).state, 'paused');
        env1.hub.db
          .prepare(
            "UPDATE launches SET revoke_reason = 'hub_restart', end_reason = 'killed', revoked_at = ended_at WHERE id = ?",
          )
          .run(build.launchId);
        // v2 台帳として移行を起動するため v2 構造へ戻す
        downgradeToV2(env1.hub.db);
        await closeEnv(env1, false);
        env2 = await restart(env1, 1);
        assert.equal(conditionOf(await resume(env2, workNo)), 'slot_end_unconfirmed');
      } finally {
        if (env2 !== null) await closeEnv(env2, false);
        rmSync(env1.tmpDir, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // ④ 終了が記録済みで未失効だった起動記録だけ
    {
      const { env: env1, dir } = await makeRestartable();
      let env2: Env | null = null;
      try {
        const { workNo, build } = await toBuilding(env1);
        await finishLaunch(env1, build, 1);
        assert.equal(ticketOf(env1, workNo).state, 'paused');
        env1.hub.db
          .prepare('UPDATE launches SET revoked_at = NULL, revoke_reason = NULL WHERE id = ?')
          .run(build.launchId);
        await closeEnv(env1, false);
        env2 = await restart(env1, 1);
        assert.equal(bootCloseCount(env2), 0);
        const res = accepted(await resumeWithCheck(env2, workNo));
        assert.equal(res.state, 'building');
      } finally {
        if (env2 !== null) await closeEnv(env2, false);
        rmSync(env1.tmpDir, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // ⑤ No.22 と同じ時刻に始まった旧版（v2）起動に boot_close_launch の操作記録がある場合の v3 移行
    {
      const { env: env1, dir } = await makeRestartable();
      let env2: Env | null = null;
      try {
        const { workNo, build } = await toBuilding(env1);
        await finishLaunch(env1, build, 1);
        accepted(await resumeWithCheck(env1, workNo));
        await env1.hub.jobs.drainJobs();
        const t22 = transitionsOf(env1, workNo).find((x) => x.transition_no === 22);
        assert.ok(t22 !== undefined);
        const second = launchesOfPhase(env1, workNo, 'build').at(-1);
        assert.ok(second !== undefined);
        env1.hub.db.prepare('UPDATE launches SET started_at = ? WHERE id = ?').run(t22.at, second.id);
        const rec = env1.launcher.launched.find((r) => r.launchId === second.id);
        assert.ok(rec !== undefined);
        await finishLaunch(env1, rec, 1);
        assert.equal(ticketOf(env1, workNo).state, 'paused');
        withImmediateTransaction(env1.hub.db, () =>
          recordOperationLog(env1.hub.db, {
            at: env1.clock.now(),
            callerKind: 'hub',
            callerRef: 'hub',
            operation: 'boot_close_launch',
            target: `launch:${second.id}`,
            result: 'accepted',
            rejectCategory: null,
            detail: { ticket_id: ticketOf(env1, workNo).id, revoke_reason: null },
          }),
        );
        downgradeToV2(env1.hub.db);
        await closeEnv(env1, false);
        env2 = await restart(env1, 1);
        assert.equal(conditionOf(await resume(env2, workNo)), 'slot_end_unconfirmed');
      } finally {
        if (env2 !== null) await closeEnv(env2, false);
        rmSync(env1.tmpDir, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});

describe('Issue 28 B-22: ハブの詳細の応答', () => {
  it('B-22: 一時停止中のチケットの詳細に pause があり、凍結でなければ frozen は偽', async () => {
    const env = await makeEnv();
    try {
      const { workNo } = await toBuilding(env);
      accepted(await pause(env, workNo));
      await env.hub.jobs.drainJobs();
      const detail = readOut(await env.hub.stamps.getTicket(workNo));
      assert.deepEqual(detail.pause, { paused_from_state: 'building', reasons: ['supervisor'] });
      assert.equal(detail.frozen, false);
      assert.ok(detail.transitions.some((t) => t.no === 20 && t.operation === 'stamp_pause'));
    } finally {
      await closeEnv(env);
    }
  });
});

describe('Issue 28 レビューの指摘への追加の試験', () => {
  it('B-02c: 終了済みで未失効の起動記録も、一時停止の判子で失効する（end_reason は書き換えない）', async () => {
    const env = await makeEnv();
    try {
      const { workNo, build } = await toBuilding(env);
      env.hub.db
        .prepare("UPDATE launches SET ended_at = ?, end_reason = 'exited', exit_code = 0 WHERE id = ?")
        .run(env.clock.now(), build.launchId);
      assert.equal(launchById(env, build.launchId).revoked_at, null);
      accepted(await pause(env, workNo));
      const l = launchById(env, build.launchId);
      assert.ok(l.revoked_at !== null);
      assert.equal(l.revoke_reason, 'killed');
      assert.equal(l.end_reason, 'exited');
      await env.hub.jobs.drainJobs();
      assert.equal(killCallsFor(env, build.pgid), 0);
    } finally {
      await closeEnv(env);
    }

    // 未失効（revoked_at が NULL）でも revoke_reason が既にある行は、理由を上書きしない
    const env2 = await makeEnv();
    try {
      const { workNo, build } = await toBuilding(env2);
      env2.hub.db
        .prepare("UPDATE launches SET revoked_at = NULL, revoke_reason = 'delivered' WHERE id = ?")
        .run(build.launchId);
      accepted(await pause(env2, workNo));
      const l = launchById(env2, build.launchId);
      assert.ok(l.revoked_at !== null);
      assert.equal(l.revoke_reason, 'delivered');
      await env2.hub.jobs.drainJobs();
    } finally {
      await closeEnv(env2);
    }
  });

  it('B-04b: 同じ起動への停止の照会が重なっても、走っている照会が終わるまで再開は stop_in_progress で拒否される', async () => {
    const env = await makeEnv();
    try {
      const { workNo, build } = await toBuilding(env);
      let release: () => void = () => undefined;
      env.launcher.killGate = new Promise<void>((r) => {
        release = r;
      });
      accepted(await pause(env, workNo));
      await waitUntil(() => killCallsFor(env, build.pgid) === 1);
      const jobs = env.hub.jobs as unknown as { handleLaunchTimeout(id: number): Promise<void> };
      const timeout = jobs.handleLaunchTimeout(build.launchId);
      build.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await waitEnded(env, build.launchId);
      await sleep(30);
      assert.equal(killCallsFor(env, build.pgid), 1);
      assert.equal(conditionOf(await resume(env, workNo)), 'stop_in_progress');
      release();
      await timeout;
      await env.hub.jobs.drainJobs();
      assert.equal(launchById(env, build.launchId).end_reason, 'killed');
      accepted(await resumeWithCheck(env, workNo));
      await env.hub.jobs.drainJobs();
    } finally {
      await closeEnv(env);
    }
  });

  it('B-04c: 停止の呼出しが例外で終わったときは、終了未確認として扱う（再開は拒否される）', async () => {
    const env = await makeEnv();
    try {
      const { workNo, build } = await toBuilding(env);
      env.launcher.killProcessGroup = async () => {
        throw new Error('試験用の例外');
      };
      accepted(await pause(env, workNo));
      await env.hub.jobs.drainJobs();
      assert.equal(noticeCount(env, workNo, 'プロセス終了確認に失敗'), 1);
      assert.notEqual(launchById(env, build.launchId).ended_at, null);
      assert.equal(conditionOf(await resume(env, workNo)), 'slot_end_unconfirmed');
      build.resolveExit?.({ type: 'exit', code: 0, signal: null });
      await env.hub.jobs.drainJobs();
      assert.equal(conditionOf(await resume(env, workNo)), 'slot_end_unconfirmed');
    } finally {
      await closeEnv(env);
    }
  });

  it('B-06c: 段B（クローンの行の読取り）で例外が出ても、冪等の記録は in_progress のまま残らず、同じキーで再送できる', async () => {
    const env = await makeEnv();
    try {
      const { workNo } = await toBuilding(env);
      accepted(await pause(env, workNo));
      await env.hub.jobs.drainJobs();
      const input = resumeInput(env, workNo, { key: 'b06c_resume_key_01' });
      env.hub.db.prepare("UPDATE clones SET base_commit = 'not-a-commit'").run();
      const res = await env.hub.stamps.submitResume(input, SESS);
      assert.equal(conditionOf(res), 'unexpected_error');
      const row = env.hub.db.prepare("SELECT status FROM idempotency WHERE idem_key = 'b06c_resume_key_01'").get() as {
        status: string;
      };
      assert.equal(row.status, 'retryable');
      assert.equal(transitionCount(env, workNo, 22), 0);
      // 直してから、同じキーで再送すると成立する
      env.hub.db.prepare('UPDATE clones SET base_commit = ?').run(COMMIT_DESIGN_1_DELIV);
      accepted(await env.hub.stamps.submitResume(input, SESS));
      await env.hub.jobs.drainJobs();
      assert.equal(transitionCount(env, workNo, 22), 1);
    } finally {
      await closeEnv(env);
    }
  });

  it('B-09b: slotDeliveredInCurrentTurn は、No.22 を除いた最新の遷移（seq が最大）を番の始まりとして比べる', async () => {
    const env = await makeEnv();
    try {
      const { workNo } = await toAccepting(env);
      await failVerdict(env, workNo);
      const t = ticketOf(env, workNo);
      const verdictAt = (
        env.hub.db
          .prepare("SELECT MAX(at) AS at FROM deliveries WHERE ticket_id = ? AND kind = 'verdict'")
          .get(t.id) as {
          at: string;
        }
      ).at;
      // 元の accepting への遷移の時刻を、判定より後にする。seq が最大の accepting への遷移（時刻は判定より前）を足す
      env.hub.db
        .prepare(
          "UPDATE transitions SET at = '2999-01-01T00:00:00.000Z' WHERE ticket_id = ? AND to_state = 'accepting'",
        )
        .run(t.id);
      const maxSeq = (env.hub.db.prepare('SELECT MAX(seq) AS m FROM transitions').get() as { m: number }).m;
      const maxTicketSeq = (
        env.hub.db.prepare('SELECT MAX(ticket_seq) AS m FROM transitions WHERE ticket_id = ?').get(t.id) as {
          m: number;
        }
      ).m;
      env.hub.db
        .prepare(
          `INSERT INTO transitions (
            seq, ticket_id, ticket_seq, transition_no, operation, from_state, to_state, from_route, to_route,
            from_scope, to_scope, from_return_count, to_return_count, from_paused_json, to_paused_json,
            actor_kind, actor_ref, evidence_kind, evidence_ref, at
          ) SELECT ?, ticket_id, ?, transition_no, operation, from_state, to_state, from_route, to_route,
            from_scope, to_scope, from_return_count, to_return_count, from_paused_json, to_paused_json,
            actor_kind, actor_ref, evidence_kind, evidence_ref, '2000-01-01T00:00:00.000Z'
          FROM transitions WHERE ticket_id = ? AND to_state = 'accepting' ORDER BY seq DESC LIMIT 1`,
        )
        .run(maxSeq + 1, maxTicketSeq + 1, t.id);
      assert.ok(verdictAt > '2000-01-01T00:00:00.000Z');
      const row = env.hub.db.prepare('SELECT * FROM tickets WHERE id = ?').get(t.id);
      const slot = { id: slotIdOf(env, workNo, 'accept'), phase: 'accept' as const };
      assert.equal(slotDeliveredInCurrentTurn(env.hub.db, row as never, slot), true);
    } finally {
      await closeEnv(env);
    }
  });

  for (const mode of ['result', 'exception'] as const) {
    it(`B-15c: クローン作成の失敗（${mode}）の記録の時点で、チケットが終端なら「一時停止しました」の通知を出さない`, async () => {
      const env = await makeEnv();
      try {
        const workNo = await openTicket(env);
        await proposeRoster(env, workNo);
        await deliverDesign(env, workNo);
        const requestId = await requestApproval(env, workNo);
        env.launcher.createClone = async () => {
          // 作成の応答を待つ間に、監督が取り消す
          accepted(await cancel(env, workNo));
          if (mode === 'exception') throw new Error('RAW-EXTERNAL-ERROR-TEXT');
          return { ok: false, error: { code: 'internal', message: '試験用の失敗' } };
        };
        await stampDesignApproval(env, workNo, requestId);
        await env.hub.jobs.drainJobs();
        assert.equal(ticketOf(env, workNo).state, 'cancelled');
        assert.equal(transitionCount(env, workNo, 20), 0);
        assert.equal(noticeCount(env, workNo, 'チケットを一時停止しました'), 0);
        assert.equal(noticeCount(env, workNo, '作業クローンの作成に失敗したため'), 1);
        for (const n of noticeSummaries(env, workNo, '')) {
          assert.ok(!n.includes('RAW-EXTERNAL-ERROR-TEXT'));
        }
      } finally {
        await closeEnv(env);
      }
    });
  }

  it('B-15d: 作業クローンの作成の呼出しが例外で終わったときも、結果が失敗のときと同じく一時停止になる（生文は通知に入らない）', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      env.launcher.createClone = async () => {
        throw new Error('RAW-EXTERNAL-ERROR-TEXT');
      };
      await approveDesign(env, workNo);
      const t = ticketOf(env, workNo);
      assert.equal(t.state, 'paused');
      assert.equal(t.paused_from_state, 'building');
      assert.equal(t.pause_reasons_json, '["cli_failure"]');
      assert.equal(launchesOfPhase(env, workNo, 'build').length, 0);
      assert.equal(transitionCount(env, workNo, 20, 'hub_pause'), 1);
      assert.equal(noticeCount(env, workNo, 'チケットを一時停止しました（理由：cli_failure'), 1);
      const matched = noticeSummaries(env, workNo, 'チケットを一時停止しました（理由：cli_failure');
      assert.ok(matched[0]?.includes('create_clone_exception'));
      for (const n of noticeSummaries(env, workNo, '')) {
        assert.ok(!n.includes('RAW-EXTERNAL-ERROR-TEXT'));
      }
      const log = env.hub.db
        .prepare("SELECT detail FROM operation_log WHERE operation = 'create_clone' AND result = 'rejected'")
        .get() as { detail: string };
      assert.ok(log.detail.includes('create_clone_exception'));
    } finally {
      await closeEnv(env);
    }
  });

  it('B-22: 画面の script は、理由・結果・操作の欄を作業番号にひもづけて持つ', async () => {
    // 条件名の HTTP の試験は test/ui/http.test.ts にある。ここでは画面の script の作りだけを見る（ブラウザでは押していない）
    const { renderStampUiPage } = await import('../../src/ui/page.ts');
    const html = renderStampUiPage({ authenticated: true });
    assert.ok(html.includes('lifecycleHostFor'));
    assert.ok(html.includes('lifecycle.resultText'));
    assert.ok(html.includes('lifecycle.workNo !== workNo'));
    assert.ok(html.includes('stillHere()'));
    assert.ok(html.includes('lifecycle.fetching'));
  });
});
