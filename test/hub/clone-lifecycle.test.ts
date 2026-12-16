import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { HubConfig, WorkNo } from '../../src/contracts/common.ts';
import type { Envelope } from '../../src/contracts/envelope.ts';
import type { CloneStatusResult } from '../../src/contracts/launcher.ts';
import { CREATE_CLEANUP_UNCONFIRMED_MESSAGE } from '../../src/contracts/launcher.ts';
import { LAUNCHER_TIMEOUT_MESSAGE, markLauncherCommunicationFailure } from '../../src/contracts/ports.ts';
import type { CancelStampInput, ResumeStampInput } from '../../src/contracts/ui-api.ts';
import {
  CliSyntaxError,
  type CommandDeps,
  confirmProcessEnded,
  createHub,
  hashToken,
  parseMainCliArgs,
  reportClonesAtStartup,
  reportLegacyHoldsAtStartup,
  runDiscardCloneCommand,
  runMainCli,
  runStatusCommand,
  startMain,
} from '../../src/hub/index.ts';
import {
  COMMIT_BUILD_1,
  COMMIT_BUILD_1_DELIV,
  COMMIT_BUILD_2,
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
  testUidDeps,
} from './fakes.ts';
import { ledgerDdlV3 } from './legacy-ledger.ts';

// Issue 51 のハブ側の試験（作業クローンの世代・作り直し・破棄・保留）。業務の進め方の部品は pause-resume.test.ts と同じ形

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
    // 乱数の口（クローンの名前に使う）と、片付けの走査の30秒の控えに使う時刻
    rng?: (size: number) => Buffer;
    nowMs?: () => number;
    // 前の運転の代用の起動係をそのまま使う（ハブだけを開き直す試験用）
    launcherCarry?: FakeLauncherPort;
  } = {},
): Promise<Env> {
  const tmpDir = opts.tmpDir ?? mkdtempSync(path.join(os.tmpdir(), 'noraneko-i28-'));
  const dbPath = opts.dbPath ?? ':memory:';
  const clock = new FakeClock(opts.clockStart);
  const git = new FakeHubGitPort();
  if (opts.carry !== undefined) {
    for (const [k, v] of opts.carry.git.branches) git.branches.set(k, v);
  }
  const launcher = opts.launcherCarry ?? new FakeLauncherPort(git);
  const hub = createHub({
    ...(opts.rng === undefined ? {} : { rng: opts.rng }),
    ...(opts.nowMs === undefined ? {} : { nowMs: opts.nowMs }),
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

// 編成の提案だけを行い、準備の完了は待たない（外部の応答を止めている試験用）
async function proposeRosterOnly(env: Env, workNo: WorkNo): Promise<void> {
  await callMcpTool(env.orch.client, 'propose_roster', {
    idempotency_key: key(env, 'roster-only'),
    work_no: workNo,
    slots: [
      { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
      { phase: 'build', cli: 'codex', model: 'gpt-5' },
      { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
    ],
  });
}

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

const resume = (env: Env, workNo: WorkNo, o: Parameters<typeof resumeInput>[2] = {}) =>
  env.hub.stamps.submitResume(resumeInput(env, workNo, o), SESS);
const cancel = (env: Env, workNo: WorkNo, o: Parameters<typeof cancelInput>[2] = {}) =>
  env.hub.stamps.submitCancel(cancelInput(env, workNo, o), SESS);

// 画面の確かめの結果の枠ごとの差分をそのまま渡して再開する
async function resumeWithCheck(env: Env, workNo: WorkNo, o: { key?: string } = {}) {
  const check = readOut(await env.hub.stamps.getStampCheck(workNo));
  return await resume(env, workNo, { ...o, clones: check.clones });
}

// ---- Issue 51 用の読み出しと進め方の部品 ----

interface CloneLite {
  id: number;
  slot_id: number;
  generation: number | null;
  path: string;
  status: string;
  hold_seq: number;
  hold_reason: string | null;
  hold_dirty_tracked: number | null;
  hold_untracked: number | null;
  rebuild_count: number;
  base_commit: string;
  created_at: string | null;
  superseded_at: string | null;
  rebuilt_at: string | null;
  released_at: string | null;
  released_hold_seq: number | null;
  discarded_at: string | null;
}

function cloneRows(env: Env): CloneLite[] {
  return env.hub.db.prepare('SELECT * FROM clones ORDER BY id').all() as unknown as CloneLite[];
}

function cloneName(c: CloneLite): string {
  return c.path.split('/').at(-1) ?? '';
}

function opLogs(
  env: Env,
  operation: string,
): Array<{ result: string; target: string | null; detail: Record<string, unknown> }> {
  const rows = env.hub.db
    .prepare('SELECT result, target, detail FROM operation_log WHERE operation = ? ORDER BY id')
    .all(operation) as Array<{ result: string; target: string | null; detail: string | null }>;
  return rows.map((r) => ({
    result: r.result,
    target: r.target,
    detail: r.detail === null ? {} : (JSON.parse(r.detail) as Record<string, unknown>),
  }));
}

function destroyCalls(env: Env): Array<{ clone_path: string; allow_uncommitted: boolean }> {
  return env.launcher.calls
    .filter((c) => c.op === 'destroyClone')
    .map((c) => c.detail as { clone_path: string; allow_uncommitted: boolean });
}

// 監督宛ての通知（宛先が監督だけのもの）のうち、句を含むものの要約
function supervisorNotices(env: Env, workNo: WorkNo, phrase: string): string[] {
  const rows = env.hub.db
    .prepare(
      `SELECT p.summary, p.to_json FROM posts p JOIN tickets t ON t.id = p.ticket_id
       WHERE t.work_no = ? AND p.kind = 'notice' AND p.author_kind = 'hub' ORDER BY p.id`,
    )
    .all(workNo) as Array<{ summary: string; to_json: string }>;
  return rows
    .filter((r) => (JSON.parse(r.to_json) as string[]).join() === 'supervisor' && r.summary.includes(phrase))
    .map((r) => r.summary);
}

// 検収の合格判定（検収担当として claim と判定を出す）
async function passVerdict(env: Env, workNo: WorkNo, commit = COMMIT_BUILD_1_DELIV): Promise<void> {
  const rec = recOf(env, workNo, 'accept');
  const conn = await connectInMemoryMcp(env.hub, rec.token, env.orchToken);
  try {
    await callMcpTool(conn.client, 'claim_contract', { idempotency_key: key(env, 'aclaim') });
    const res = await callMcpTool(conn.client, 'submit_verdict', {
      idempotency_key: key(env, 'pverdict'),
      verdict: 'pass',
      target_commit: commit,
      summary: '合格',
    });
    assert.equal(res.outcome, 'accepted');
  } finally {
    await conn.close();
  }
  await env.hub.jobs.drainJobs();
  await waitEnded(env, rec.launchId);
}

// マージ可能宣言から完了（No.14）まで
async function completeTicket(env: Env, workNo: WorkNo, commit = COMMIT_BUILD_1_DELIV): Promise<void> {
  const res = await callMcpTool(env.orch.client, 'declare_mergeable', {
    idempotency_key: key(env, 'mergeable'),
    work_no: workNo,
    target_commit: commit,
  });
  assert.equal(res.outcome, 'accepted');
  env.git.mergeEvidenceValue = {
    base_head: COMMIT_MERGE_1,
    merged: true,
    how: 'merge_commit',
    merge_commit: COMMIT_MERGE_1,
    work_side_head: commit,
    committer: { name: 'Supervisor', email: 'supervisor@example.invalid' },
    by_supervisor: true,
    commits_after_accept: [],
  };
  await env.hub.jobs.runMergeCheckOnce();
  assert.equal(ticketOf(env, workNo).state, 'done');
}

// 製造の起動を、終了コード 1 で終わらせて一時停止にし、再開の判子で新しい世代を起こす
async function failAndResumeBuild(env: Env, workNo: WorkNo): Promise<LaunchedWorkerRecord> {
  await finishLaunch(env, recOf(env, workNo, 'build'), 1);
  assert.equal(ticketOf(env, workNo).state, 'paused');
  accepted(await resumeWithCheck(env, workNo));
  await env.hub.jobs.drainJobs();
  return recOf(env, workNo, 'build');
}

// 乱数の口：4バイトの要求だけ、1から数える固定の値を返す（クローンの名前の試験用）
function countingRng(): (size: number) => Buffer {
  let n = 0;
  return (size: number) => {
    if (size !== 4) return Buffer.alloc(size, 7);
    n += 1;
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n, 0);
    return b;
  };
}

interface Restartable {
  env: Env;
  dir: string;
}

async function makeRestartable(): Promise<Restartable> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-i51-db-'));
  const env = await makeEnv({ dbPath: path.join(dir, 'ledger.db') });
  return { env, dir };
}

async function restart(prev: Env, n: number, extra: { launcherCarry?: FakeLauncherPort } = {}): Promise<Env> {
  return await makeEnv({
    tmpDir: prev.tmpDir,
    dbPath: prev.dbPath,
    clockStart: `2026-12-${String(10 + n).padStart(2, '0')}T00:00:00.000Z`,
    carry: prev,
    keyBase: n * 1000,
    ...extra,
  });
}

describe('Issue 51 C-07：世代（作業クローンの名前、creating の記録、起動記録との結び付き）', () => {
  it('C-07: 起動し直すたびに世代が増え、行が3つ（superseded 2・active 1）、名前が3つとも違って規則に合い、起動記録が自分の行を指し、受注が呼んだ起動の場所を返す', async () => {
    const env = await makeEnv();
    try {
      // 作成を頼む時点で、その行が creating で確定していること
      const statusAtCall: string[] = [];
      const origCreate = env.launcher.createClone.bind(env.launcher);
      env.launcher.createClone = async (req) => {
        const row = env.hub.db.prepare('SELECT status FROM clones WHERE path = ?').get(req.clone_path) as
          | { status: string }
          | undefined;
        statusAtCall.push(row?.status ?? 'none');
        return await origCreate(req);
      };
      const { workNo } = await toBuilding(env);
      await failAndResumeBuild(env, workNo);
      await failAndResumeBuild(env, workNo);
      const buildSlot = slotIdOf(env, workNo, 'build');
      const rows = cloneRows(env).filter((c) => c.slot_id === buildSlot);
      assert.deepEqual(
        rows.map((c) => c.status),
        ['superseded', 'superseded', 'active'],
      );
      assert.deepEqual(
        rows.map((c) => c.generation),
        [1, 2, 3],
      );
      const names = rows.map(cloneName);
      assert.equal(new Set(names).size, 3);
      for (const [i, name] of names.entries()) {
        assert.match(name, new RegExp(`^${buildSlot}-g${i + 1}-[0-9a-f]{8}$`));
      }
      assert.ok(statusAtCall.length >= 4);
      assert.ok(
        statusAtCall.every((s) => s === 'creating'),
        statusAtCall.join(),
      );
      // 起動記録の clone_id は、その起動のために用意した行を指す
      const launches = launchesOfPhase(env, workNo, 'build');
      assert.deepEqual(
        launches.map(
          (l) =>
            (env.hub.db.prepare('SELECT clone_id FROM launches WHERE id = ?').get(l.id) as { clone_id: number })
              .clone_id,
        ),
        rows.map((c) => c.id),
      );
      // 受注は、呼んだ起動のクローンの場所を返す
      const last = recOf(env, workNo, 'build');
      const conn = await connectInMemoryMcp(env.hub, last.token, env.orchToken);
      try {
        const claim = await callMcpTool<{ clone_path: string }>(conn.client, 'claim_contract', {
          idempotency_key: key(env, 'claim3'),
        });
        assert.equal(claim.outcome, 'accepted');
        if (claim.outcome === 'accepted') assert.equal(claim.hub.clone_path, rows[2]?.path);
      } finally {
        await conn.close();
      }
    } finally {
      await closeEnv(env);
    }
  });

  const responseCases: Array<{
    name: string;
    setup: (env: Env) => void;
    status: string;
    paused: boolean;
    hold?: string;
  }> = [
    {
      name: '先頭の不一致（clone_head_mismatch）',
      setup: (env) => {
        env.launcher.createCloneHeadOverride = '9'.repeat(40);
      },
      status: 'superseded',
      paused: true,
    },
    {
      name: '起動係の拒否（precondition）',
      setup: (env) => {
        env.launcher.refuseCreateClone = true;
      },
      status: 'create_failed',
      paused: true,
    },
    {
      name: '起動係自身の internal の拒否',
      setup: (env) => {
        env.launcher.createClone = async () => ({ ok: false, error: { code: 'internal', message: '内部の失敗' } });
      },
      status: 'create_failed',
      paused: true,
    },
    {
      name: '起動係自身の internal（文が「起動係の」で始まる）の拒否',
      setup: (env) => {
        env.launcher.createClone = async () => ({
          ok: false,
          error: { code: 'internal', message: '起動係の内部処理で予期しないエラーが発生しました' },
        });
      },
      status: 'create_failed',
      paused: true,
    },
    {
      name: '作りかけを消せたか確かめられない拒否',
      setup: (env) => {
        env.launcher.createClone = async () => ({
          ok: false,
          error: { code: 'internal', message: CREATE_CLEANUP_UNCONFIRMED_MESSAGE },
        });
      },
      status: 'discard_hold',
      paused: true,
      hold: 'create_unknown',
    },
    {
      name: '例外',
      setup: (env) => {
        env.launcher.createClone = async () => {
          throw new Error('例外');
        };
      },
      status: 'discard_hold',
      paused: true,
      hold: 'create_unknown',
    },
    {
      name: '応答なし・不正な応答（ポートの通信の失敗）',
      setup: (env) => {
        env.launcher.createClone = async () => ({
          ok: false,
          error: markLauncherCommunicationFailure({ code: 'internal', message: '起動係の応答が空です' }),
        });
      },
      status: 'discard_hold',
      paused: true,
      hold: 'create_unknown',
    },
  ];
  for (const c of responseCases) {
    it(`C-07: 作成の応答が「${c.name}」のとき、行は ${c.status} になり、自動の片付けの対象にならない`, async () => {
      const env = await makeEnv();
      try {
        const workNo = await openTicket(env);
        c.setup(env);
        await proposeRoster(env, workNo);
        const rows = cloneRows(env);
        assert.equal(rows.length, 1);
        assert.equal(rows[0]?.status, c.status);
        assert.equal(rows[0]?.hold_reason ?? undefined, c.hold);
        assert.equal(ticketOf(env, workNo).state, c.paused ? 'paused' : 'opened');
        if (c.hold !== undefined) {
          assert.equal(rows[0]?.hold_seq, 1);
          const notices = supervisorNotices(env, workNo, '破棄保留にしました');
          assert.equal(notices.length, 1);
          assert.ok(notices[0]?.includes(`--hub-dir ${env.tmpDir}`), notices[0]);
          assert.ok(notices[0]?.includes(`--hold ${rows[0]?.id}:1`), notices[0]);
        }
        // 再開しても、このチケットは終端でないので何も消えず、保留の行は自動では呼ばれない
        await env.hub.jobs.drainJobs();
        assert.equal(destroyCalls(env).length, 0);
      } finally {
        await closeEnv(env);
      }
    });
  }

  it('C-07: 作成の応答の前にハブが止まると、次の起動で creating が create_unknown の保留になり、通知が1件出て、not_found で破棄済みにしない', async () => {
    const { env: env1, dir } = await makeRestartable();
    let env2: Env | null = null;
    let release: () => void = () => undefined;
    try {
      const gate = new Promise<void>((r) => {
        release = r;
      });
      env1.launcher.createClone = async () => {
        await gate;
        return {
          ok: false,
          error: markLauncherCommunicationFailure({ code: 'internal', message: '起動係の応答が空です' }),
        };
      };
      const workNo = await openTicket(env1);
      await callMcpTool(env1.orch.client, 'propose_roster', {
        idempotency_key: key(env1, 'roster-stop'),
        work_no: workNo,
        slots: [
          { phase: 'design', cli: 'claude', model: 'claude-sonnet' },
          { phase: 'build', cli: 'codex', model: 'gpt-5' },
          { phase: 'accept', cli: 'agy', model: 'gemini-pro' },
        ],
      });
      await waitUntil(() => cloneRows(env1).some((c) => c.status === 'creating'));
      env2 = await restart(env1, 1);
      const rows = cloneRows(env2);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.status, 'discard_hold');
      assert.equal(rows[0]?.hold_reason, 'create_unknown');
      assert.equal(supervisorNotices(env2, workNo, '作成の結果が分かりません').length, 1);
      await env2.hub.jobs.drainJobs();
      assert.equal(destroyCalls(env2).length, 0);
    } finally {
      release();
      if (env2 !== null) await closeEnv(env2, false);
      await closeEnv(env1, false);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Issue 51 C-08：作成を拒否された後の場所（#20）', () => {
  it('C-08: 前の通しの残りと名前が重なって作成が拒否されても、再開の判子だけで別の名前で起動まで進み、拒否された場所の物は取消しの後の片付けでも消えない', async () => {
    const env = await makeEnv({ rng: countingRng() });
    try {
      env.launcher.strictClonePaths = true;
      const workNo = await openTicket(env);
      // ハブが最初に選ぶ場所（枠1・世代1・乱数 00000001）に、前の通しの残りに当たる物を置く
      const occupied = `${env.tmpDir}/clones/${workNo}/1-g1-00000001`;
      env.launcher.occupiedClonePaths.add(occupied);
      env.launcher.clones.set(occupied, { head: COMMIT_BUILD_1, branch: 'x', dirty: false });
      // 旧い形の名前の残りも置く（拒否されない）
      env.launcher.occupiedClonePaths.add(`${env.tmpDir}/clones/${workNo}/1`);
      env.launcher.occupiedClonePaths.add(`${env.tmpDir}/clones/${workNo}/1-g2`);
      await proposeRoster(env, workNo);
      const t = ticketOf(env, workNo);
      assert.equal(t.state, 'paused');
      assert.equal(t.pause_reasons_json, '["cli_failure"]');
      const notices = noticeSummaries(env, workNo, 'チケットを一時停止しました（理由：cli_failure');
      assert.equal(notices.length, 1);
      assert.ok(notices[0]?.includes('再開すると、別の場所に作り直します'), notices[0]);
      assert.ok(!notices[0]?.includes('ハブ機で片付けてから'), notices[0]);
      assert.deepEqual(
        cloneRows(env).map((c) => [cloneName(c), c.status]),
        [['1-g1-00000001', 'create_failed']],
      );
      // 再開の判子（ハブ機の片付けなし）で、別の名前の作成が通り、起動まで進む
      accepted(await resumeWithCheck(env, workNo));
      await env.hub.jobs.drainJobs();
      assert.deepEqual(
        cloneRows(env).map((c) => [cloneName(c), c.status]),
        [
          ['1-g1-00000001', 'create_failed'],
          ['1-g1-00000002', 'active'],
        ],
      );
      assert.equal(launchesOfPhase(env, workNo, 'design').length, 1);
      // 続けて取り消し、担当の終了の後の片付けでも、拒否された場所の物は destroy-clone に渡らず、中身ごと残る
      accepted(await cancel(env, workNo));
      await env.hub.jobs.drainJobs();
      assert.deepEqual(
        destroyCalls(env).map((c) => c.clone_path),
        [`${env.tmpDir}/clones/${workNo}/1-g1-00000002`],
      );
      assert.ok(env.launcher.clones.has(occupied));
      assert.equal(cloneRows(env).find((c) => c.path === occupied)?.status, 'create_failed');
    } finally {
      await closeEnv(env);
    }
  });
});

describe('Issue 51 C-09：検収の作業クローンの作り直し', () => {
  // 検収の合格まで行かず、失敗の判定で製造へ戻し、2回目の製造の納品から2回目の検収の起動までを進める
  async function toSecondAccept(env: Env): Promise<{ workNo: WorkNo; acceptRowId: number }> {
    const { workNo } = await toAccepting(env);
    const acceptSlot = slotIdOf(env, workNo, 'accept');
    const row = cloneRows(env).find((c) => c.slot_id === acceptSlot);
    assert.ok(row !== undefined && row.status === 'active');
    await failVerdict(env, workNo);
    const ret = await callMcpTool(env.orch.client, 'decide_return', {
      idempotency_key: key(env, 'decret'),
      work_no: workNo,
      return_to: 'building',
    });
    assert.equal(ret.outcome, 'accepted');
    await env.hub.jobs.drainJobs();
    return { workNo, acceptRowId: row.id };
  }

  async function submitBuild2(env: Env, workNo: WorkNo, drainAfter = true): Promise<void> {
    const rec = recOf(env, workNo, 'build');
    const conn = await connectInMemoryMcp(env.hub, rec.token, env.orchToken);
    try {
      await callMcpTool(conn.client, 'claim_contract', { idempotency_key: key(env, 'b2claim') });
      env.launcher.setCloneHead(rec.clonePath, COMMIT_BUILD_2);
      env.launcher.nextDeliveryMap.set(COMMIT_BUILD_2, COMMIT_BUILD_2_DELIV);
      const res = await callMcpTool(conn.client, 'submit_deliverable', {
        idempotency_key: key(env, 'b2deliv'),
        target_commit: COMMIT_BUILD_2,
        report: {
          summary: '修正',
          refs: [{ commit: COMMIT_BUILD_2 }],
          verification_done: [],
          not_verified: [],
          subagents_used: false,
        },
      });
      assert.equal(res.outcome, 'accepted', JSON.stringify(res));
    } finally {
      await conn.close();
    }
    if (drainAfter) await env.hub.jobs.drainJobs();
  }

  it('C-09: 2回目の検収の起動で、clone-status の結果が clone_rebuild_started に確定した後に rebuild-clone が最新の製造納品のコミットで1回呼ばれ、同じ行の base_commit・rebuilt_at・rebuild_count・操作記録（有無だけ）が残る', async () => {
    const env = await makeEnv();
    try {
      const { workNo, acceptRowId } = await toSecondAccept(env);
      const acceptRow = cloneRows(env).find((c) => c.id === acceptRowId);
      assert.ok(acceptRow !== undefined);
      // 検収の担当が作った変更が残っている状態
      const st = env.launcher.clones.get(acceptRow.path);
      assert.ok(st !== undefined);
      st.dirty = true;
      st.untracked = true;
      const startedBeforeRebuild: number[] = [];
      env.launcher.rebuildCloneOverride = async () => {
        startedBeforeRebuild.push(opLogs(env, 'clone_rebuild_started').length);
        return null;
      };
      // 製造をやり直して、2回目の検収の起動まで進める
      await submitBuild2(env, workNo);
      const rebuildCalls = env.launcher.calls.filter((c) => c.op === 'rebuildClone');
      assert.equal(rebuildCalls.length, 1);
      assert.equal(rebuildCalls[0]?.commit, COMMIT_BUILD_2_DELIV);
      assert.equal(rebuildCalls[0]?.detail?.clone_path, acceptRow.path);
      assert.deepEqual(startedBeforeRebuild, [1], 'rebuild-clone の前に clone_rebuild_started が確定している');
      const after = cloneRows(env).find((c) => c.id === acceptRowId);
      assert.equal(after?.base_commit, COMMIT_BUILD_2_DELIV);
      assert.equal(after?.rebuild_count, 1);
      assert.notEqual(after?.rebuilt_at ?? null, null);
      assert.equal(after?.status, 'active');
      const started = opLogs(env, 'clone_rebuild_started');
      assert.equal(started[0]?.detail.had_dirty_tracked, true);
      assert.equal(started[0]?.detail.had_untracked, true);
      const done = opLogs(env, 'clone_rebuild');
      assert.equal(done.length, 1);
      assert.equal(done[0]?.result, 'accepted');
      assert.equal(done[0]?.detail.had_dirty_tracked, true);
      assert.equal(done[0]?.detail.had_untracked, true);
      assert.equal(JSON.stringify(done[0]?.detail).includes('.ts'), false);
      // 検収の起動は、同じ行を指す。BR-062 の照合（始めたコミット）は今のまま
      const launches = launchesOfPhase(env, workNo, 'accept');
      assert.equal(launches.length, 2);
      assert.equal(
        (
          env.hub.db.prepare('SELECT clone_id FROM launches WHERE id = ?').get(launches[1]?.id ?? 0) as {
            clone_id: number;
          }
        ).clone_id,
        acceptRowId,
      );
      assert.equal(
        (
          env.hub.db.prepare('SELECT start_commit FROM launches WHERE id = ?').get(launches[1]?.id ?? 0) as {
            start_commit: string;
          }
        ).start_commit,
        COMMIT_BUILD_2_DELIV,
      );
    } finally {
      await closeEnv(env);
    }
  });

  const fallbackCases: Array<{
    name: string;
    setup: (env: Env, acceptPath: string) => void;
    condition: string;
    rebuildCalled: boolean;
  }> = [
    {
      name: 'clone-status が失敗',
      setup: (env, p) => {
        env.launcher.cloneStatusOverride = async (req) =>
          req.clone_path === p ? { ok: false, error: { code: 'internal', message: '失敗' } } : null;
      },
      condition: 'clone_status_unavailable',
      rebuildCalled: false,
    },
    {
      name: 'clone-status の応答が untracked を持たない（古い起動係）',
      setup: (env, p) => {
        env.launcher.cloneStatusOverride = async (req) =>
          req.clone_path === p
            ? {
                ok: true,
                result: { head: COMMIT_BUILD_1_DELIV, branch: 'x', dirty_tracked: false } satisfies CloneStatusResult,
              }
            : null;
      },
      condition: 'clone_status_unavailable',
      rebuildCalled: false,
    },
    {
      name: 'rebuild-clone が拒否',
      setup: (env) => {
        env.launcher.rebuildCloneOverride = async () => ({
          ok: false,
          error: { code: 'git_failed', message: '失敗' },
        });
      },
      condition: 'rebuild_clone_git_failed',
      rebuildCalled: true,
    },
    {
      name: 'rebuild-clone が例外',
      setup: (env) => {
        env.launcher.rebuildCloneOverride = async () => {
          throw new Error('例外');
        };
      },
      condition: 'rebuild_clone_internal',
      rebuildCalled: true,
    },
    {
      name: 'rebuild-clone が時間切れ',
      setup: (env) => {
        env.launcher.rebuildCloneOverride = async () => ({
          ok: false,
          error: markLauncherCommunicationFailure({ code: 'internal', message: '起動係の応答が時間切れです' }),
        });
      },
      condition: 'rebuild_clone_internal',
      rebuildCalled: true,
    },
    {
      name: '古い起動係（未知の操作名）',
      setup: (env) => {
        env.launcher.rebuildCloneOverride = async () => ({
          ok: false,
          error: { code: 'invalid_input', message: '未知の操作名です' },
        });
      },
      condition: 'rebuild_clone_invalid_input',
      rebuildCalled: true,
    },
    {
      name: '同じ場所で前の操作が続いている（operation_in_progress。C-18 ⑥）',
      setup: (env) => {
        env.launcher.rebuildCloneOverride = async () => ({
          ok: false,
          error: { code: 'precondition', message: '同じ場所で前の操作が続いています（operation_in_progress）' },
        });
      },
      condition: 'operation_in_progress',
      rebuildCalled: true,
    },
  ];
  for (const fc of fallbackCases) {
    it(`C-09: ${fc.name}のときは、前の行が superseded になり、新しい世代が作られる`, async () => {
      const env = await makeEnv();
      try {
        const { workNo, acceptRowId } = await toSecondAccept(env);
        fc.setup(env, cloneRows(env).find((c) => c.id === acceptRowId)?.path ?? '');
        await submitBuild2(env, workNo);
        assert.equal(env.launcher.calls.filter((c) => c.op === 'rebuildClone').length, fc.rebuildCalled ? 1 : 0);
        const rows = cloneRows(env).filter((c) => c.slot_id === slotIdOf(env, workNo, 'accept'));
        assert.deepEqual(
          rows.map((c) => c.status),
          ['superseded', 'active'],
        );
        assert.equal(rows[0]?.id, acceptRowId);
        assert.equal(rows[1]?.generation, 2);
        const rej = opLogs(env, 'clone_rebuild').filter((l) => l.result === 'rejected');
        assert.equal(rej.length, 1);
        assert.equal(rej[0]?.detail.condition, fc.condition);
        assert.equal(launchesOfPhase(env, workNo, 'accept').length, 2);
      } finally {
        await closeEnv(env);
      }
    });
  }

  it('C-09: 本線の作業ブランチの先頭と最新の製造納品のコミットが食い違うと、clone-status・rebuild-clone・create-clone のどれも呼ばれず、状態遷移による予約は一時停止になる', async () => {
    const env = await makeEnv();
    try {
      const { workNo } = await toSecondAccept(env);
      const callsBefore = env.launcher.calls.filter((c) =>
        ['cloneStatus', 'rebuildClone', 'createClone'].includes(c.op),
      ).length;
      // 納品後処理の検査のあと、検収の起動の前に、作業ブランチの先頭が別のコミットへ動く
      const origChecks = env.launcher.runChecks.bind(env.launcher);
      env.launcher.runChecks = async (req) => {
        const r = await origChecks(req);
        env.git.branches.set(`noraneko/${workNo}`, COMMIT_DESIGN_1);
        return r;
      };
      await submitBuild2(env, workNo);
      const callsAfter = env.launcher.calls.filter((c) =>
        ['cloneStatus', 'rebuildClone', 'createClone'].includes(c.op),
      ).length;
      // 製造の再起動の分の create-clone は数えない（検収の枠の呼出しだけを見る）
      const acceptPath = cloneRows(env).find((c) => c.slot_id === slotIdOf(env, workNo, 'accept'))?.path;
      assert.equal(
        env.launcher.calls.filter(
          (c) => ['cloneStatus', 'rebuildClone'].includes(c.op) && c.detail?.clone_path === acceptPath,
        ).length,
        0,
      );
      assert.ok(callsAfter >= callsBefore);
      const t = ticketOf(env, workNo);
      assert.equal(t.state, 'paused');
      assert.equal(t.pause_reasons_json, '["cli_failure"]');
      const notices = noticeSummaries(env, workNo, '検収の対象の版を決められなかった');
      assert.equal(notices.length, 1);
      assert.ok(notices[0]?.includes(COMMIT_BUILD_2_DELIV) && notices[0]?.includes(COMMIT_DESIGN_1), notices[0]);
      assert.equal(launchesOfPhase(env, workNo, 'accept').length, 1);
    } finally {
      await closeEnv(env);
    }
  });

  it('C-09: 作り直しが失敗し、代わりの作成も拒否されると、前の行は superseded、新しい行は create_failed で、チケットが一時停止（cli_failure）し、通知が1件出て、検収の起動は作られない', async () => {
    const env = await makeEnv();
    try {
      const { workNo, acceptRowId } = await toSecondAccept(env);
      env.launcher.rebuildCloneOverride = async () => ({ ok: false, error: { code: 'git_failed', message: '失敗' } });
      env.launcher.refuseCreateClone = true;
      const accepts = launchesOfPhase(env, workNo, 'accept').length;
      await submitBuild2(env, workNo);
      const rows = cloneRows(env).filter((c) => c.slot_id === slotIdOf(env, workNo, 'accept'));
      assert.equal(rows.find((c) => c.id === acceptRowId)?.status, 'superseded');
      assert.equal(rows.filter((c) => c.status === 'create_failed').length, 1);
      const t = ticketOf(env, workNo);
      assert.equal(t.state, 'paused');
      assert.equal(t.pause_reasons_json, '["cli_failure"]');
      assert.equal(noticeCount(env, workNo, '作業クローンの作成に失敗したため'), 1);
      assert.equal(launchesOfPhase(env, workNo, 'accept').length, accepts, '検収の起動は作られない');
      assert.equal(opLogs(env, 'clone_rebuild').filter((l) => l.result === 'rejected').length, 1);
    } finally {
      await closeEnv(env);
    }
  });

  it('C-15（作り直し）: 検収の作り直しの応答の前に計画停止の待機に入り、作り直しが失敗で戻っても、結果を記録した後に新しいクローンを作らず、予約を持ち越す', async () => {
    const env = await makeEnv();
    let release: () => void = () => undefined;
    try {
      const { workNo, acceptRowId } = await toSecondAccept(env);
      const gate = new Promise<void>((r) => {
        release = r;
      });
      env.launcher.rebuildCloneOverride = async () => {
        await gate;
        return { ok: false, error: { code: 'git_failed', message: '失敗' } };
      };
      const createsBefore = env.launcher.calls.filter((c) => c.op === 'createClone').length;
      await submitBuild2(env, workNo, false);
      await waitUntil(() => env.launcher.calls.some((c) => c.op === 'rebuildClone'));
      assert.ok(env.hub.requestDrain().snapshot !== null);
      release();
      await env.hub.jobs.drainJobs();
      assert.equal(cloneRows(env).find((c) => c.id === acceptRowId)?.status, 'superseded', '結果は記録される');
      assert.equal(opLogs(env, 'clone_rebuild').filter((l) => l.result === 'rejected').length, 1);
      assert.equal(
        env.launcher.calls.filter((c) => c.op === 'createClone').length,
        createsBefore,
        '待機中は代わりの作成を始めない',
      );
      const waiting = env.hub.db
        .prepare("SELECT COUNT(*) AS n FROM launch_reservations WHERE status = 'waiting'")
        .get() as { n: number };
      assert.ok(waiting.n >= 1);
    } finally {
      release();
      await closeEnv(env);
    }
  });
});

describe('Issue 51 C-10・C-11：完了と取消しの後の片付け', () => {
  it('C-10: 世代が複数あるチケットを完了（No.14）にすると、担当の終了の後に active・superseded の行だけに destroy-clone が呼ばれ、create_failed は呼ばれずに残り、写しの参照が消え、台帳の行は消えない', async () => {
    const env = await makeEnv();
    try {
      const { workNo } = await toBuilding(env);
      await failAndResumeBuild(env, workNo); // 製造の世代2
      // 製造の再起動が拒否される試み（create_failed の行ができる）
      await finishLaunch(env, recOf(env, workNo, 'build'), 1);
      env.launcher.refuseCreateClone = true;
      accepted(await resumeWithCheck(env, workNo));
      await env.hub.jobs.drainJobs();
      assert.equal(ticketOf(env, workNo).state, 'paused');
      env.launcher.refuseCreateClone = false;
      accepted(await resumeWithCheck(env, workNo));
      await env.hub.jobs.drainJobs();
      const build = await submitBuild(env, workNo);
      await env.hub.jobs.drainJobs();
      await waitEnded(env, build.launchId);
      await passVerdict(env, workNo);
      const rowsBefore = cloneRows(env);
      const failedRow = rowsBefore.find((c) => c.status === 'create_failed');
      assert.ok(failedRow !== undefined);
      // 世代の1つは、場所が既に無い
      const superseded = rowsBefore.filter((c) => c.status === 'superseded');
      assert.ok(superseded.length >= 2);
      const gone = superseded[0];
      assert.ok(gone !== undefined);
      env.launcher.clones.delete(gone.path);
      const targets = rowsBefore.filter((c) => c.status === 'active' || c.status === 'superseded');
      assert.equal(destroyCalls(env).length, 0, '完了の前は破棄しない');
      await completeTicket(env, workNo);
      await env.hub.jobs.drainJobs();
      assert.deepEqual(
        destroyCalls(env)
          .map((c) => c.clone_path)
          .sort(),
        targets.map((c) => c.path).sort(),
      );
      assert.ok(destroyCalls(env).every((c) => c.allow_uncommitted === false));
      const after = cloneRows(env);
      assert.equal(after.length, rowsBefore.length, '台帳の行は消えない');
      for (const t of targets) assert.equal(after.find((c) => c.id === t.id)?.status, 'discarded');
      assert.equal(after.find((c) => c.id === failedRow.id)?.status, 'create_failed');
      const logs = opLogs(env, 'clone_discard');
      assert.equal(logs.length, targets.length);
      assert.equal(logs.filter((l) => l.detail.already_gone === true).length, 1);
      assert.equal(opLogs(env, 'clone_discard_started').length, targets.length);
      assert.ok(env.git.calls.some((c) => c.op === 'deleteMirrorRefs' && c.detail?.work_no === workNo));
    } finally {
      await closeEnv(env);
    }
  });

  it('C-11: 取消しで写しの参照が消え、担当の終了の記録までは破棄が呼ばれず、終了の後に対象の行だけに1回ずつ呼ばれる。create_failed と解いていない create_unknown は触らない', async () => {
    const env = await makeEnv();
    try {
      const { workNo } = await toBuilding(env);
      await finishLaunch(env, recOf(env, workNo, 'build'), 1);
      env.launcher.refuseCreateClone = true;
      accepted(await resumeWithCheck(env, workNo));
      await env.hub.jobs.drainJobs();
      env.launcher.refuseCreateClone = false;
      accepted(await resumeWithCheck(env, workNo));
      await env.hub.jobs.drainJobs();
      const running = recOf(env, workNo, 'build');
      // 解いていない create_unknown の保留の行（場所に実体がある）
      const buildSlot = slotIdOf(env, workNo, 'build');
      const unknownPath = `${env.tmpDir}/clones/${workNo}/${buildSlot}-g9-deadbeef`;
      env.hub.db
        .prepare(
          `INSERT INTO clones (slot_id, generation, path, owner_user, base_commit, status, requested_at, hold_seq, hold_at, hold_reason)
           VALUES (?, 9, ?, 'w', ?, 'discard_hold', ?, 1, ?, 'create_unknown')`,
        )
        .run(buildSlot, unknownPath, COMMIT_BUILD_1, env.clock.now(), env.clock.now());
      env.launcher.clones.set(unknownPath, { head: COMMIT_BUILD_1, branch: 'x', dirty: false });
      const rows = cloneRows(env);
      const targets = rows.filter((c) => c.status === 'active' || c.status === 'superseded');
      const untouched = rows.filter((c) => c.status === 'create_failed' || c.status === 'discard_hold');
      assert.equal(untouched.length, 2);
      for (const u of untouched) {
        if (!env.launcher.clones.has(u.path))
          env.launcher.clones.set(u.path, { head: COMMIT_BUILD_1, branch: 'x', dirty: false });
      }
      let releaseKill: () => void = () => undefined;
      env.launcher.killGate = new Promise<void>((r) => {
        releaseKill = r;
      });
      accepted(await cancel(env, workNo));
      await sleep(80);
      env.hub.jobs.notifyPeriodicScan();
      await sleep(80);
      assert.ok(
        env.git.calls.some((c) => c.op === 'deleteMirrorRefs' && c.detail?.work_no === workNo),
        '参照の消去は担当の終了を待たない',
      );
      assert.equal(destroyCalls(env).length, 0, '担当の終了の記録までは破棄しない');
      releaseKill();
      await waitEnded(env, running.launchId);
      await env.hub.jobs.drainJobs();
      assert.deepEqual(
        destroyCalls(env)
          .map((c) => c.clone_path)
          .sort(),
        targets.map((c) => c.path).sort(),
      );
      const after = cloneRows(env);
      for (const t of targets) assert.equal(after.find((c) => c.id === t.id)?.status, 'discarded');
      for (const u of untouched) {
        const a = after.find((c) => c.id === u.id);
        assert.equal(a?.status, u.status);
        assert.equal(a?.hold_seq, u.hold_seq);
        assert.ok(env.launcher.clones.has(u.path), '場所の実体が残る');
      }
      assert.equal(after.length, rows.length);
      assert.equal(
        (env.hub.db.prepare('SELECT COUNT(*) AS n FROM launches').get() as { n: number }).n,
        launchesOf(env, workNo).length,
      );
    } finally {
      await closeEnv(env);
    }
  });

  it('C-11: 終了未確認の起動があるチケットの取消しは、confirm-ended の記録までは破棄を呼ばない', async () => {
    const env = await makeEnv();
    try {
      const { workNo, build } = await toBuilding(env);
      env.launcher.killRemaining = 1;
      accepted(await cancel(env, workNo));
      await env.hub.jobs.drainJobs();
      await waitEnded(env, build.launchId);
      await env.hub.jobs.drainJobs();
      assert.equal(destroyCalls(env).length, 0);
      const unconfirmed = env.hub.db
        .prepare('SELECT launch_id FROM launch_end_unconfirmed WHERE confirmed_at IS NULL')
        .all() as Array<{ launch_id: number }>;
      assert.equal(unconfirmed.length, 1);
      const res = confirmProcessEnded(env.hub.db, {
        target: { kind: 'launch', launchId: unconfirmed[0]?.launch_id ?? 0 },
        confirmedByUid: 501,
        now: env.clock.now(),
      });
      assert.equal(res.ok, true);
      env.hub.jobs.notifyPeriodicScan();
      await env.hub.jobs.drainJobs();
      assert.equal(destroyCalls(env).length, cloneRows(env).length);
    } finally {
      await closeEnv(env);
    }
  });
});

describe('Issue 51 C-12・C-18：破棄保留と保留の解除、operation_in_progress', () => {
  // 製造中の取消しで、担当が終わった状態（クローンの行は design と build の2つ active）
  async function cancelledWithBuildClone(env: Env): Promise<{ workNo: WorkNo; buildPath: string }> {
    const { workNo } = await toBuilding(env);
    const buildSlot = slotIdOf(env, workNo, 'build');
    const buildRow = cloneRows(env).find((c) => c.slot_id === buildSlot);
    assert.ok(buildRow !== undefined);
    return { workNo, buildPath: buildRow.path };
  }

  const holdCases: Array<{
    name: string;
    setup: (env: Env, buildPath: string) => void;
    reason: string;
    dirty?: number | null;
    untracked?: number | null;
    // 操作記録の detail.code（拒否の区分を独立した項目で残す。指摘20）
    code?: string;
    // 通知の文に入るべき文字列（確かめた差分・未追跡の値。指摘20）
    notice?: string;
  }> = [
    {
      name: '追跡済みファイルの差分',
      setup: (env, p) => {
        const st = env.launcher.clones.get(p);
        if (st !== undefined) {
          st.dirty = true;
          st.untracked = false;
        }
      },
      reason: 'uncommitted',
      dirty: 1,
      untracked: 0,
      notice: '差分：あり、未追跡：なし',
    },
    {
      name: '未追跡のファイルだけ',
      setup: (env, p) => {
        const st = env.launcher.clones.get(p);
        if (st !== undefined) st.untracked = true;
      },
      reason: 'uncommitted',
      dirty: 0,
      untracked: 1,
      notice: '差分：なし、未追跡：あり',
    },
    {
      name: 'kept の status_unknown',
      setup: (env, p) => {
        env.launcher.destroyCloneOverride = async (req) =>
          req.clone_path === p
            ? { ok: true, result: { outcome: 'kept', reason: 'status_unknown', dirty_tracked: null, untracked: null } }
            : null;
      },
      reason: 'status_unknown',
      dirty: null,
      untracked: null,
    },
    {
      name: 'path_not_allowed の拒否',
      setup: (env, p) => {
        env.launcher.destroyCloneOverride = async (req) =>
          req.clone_path === p ? { ok: false, error: { code: 'path_not_allowed', message: '場所が不正' } } : null;
      },
      reason: 'status_unknown',
      code: 'path_not_allowed',
    },
    {
      name: '例外',
      setup: (env, p) => {
        env.launcher.destroyCloneOverride = async (req) => {
          if (req.clone_path === p) throw new Error('例外');
          return null;
        };
      },
      reason: 'status_unknown',
    },
    {
      name: '不正な応答',
      setup: (env, p) => {
        env.launcher.destroyCloneOverride = async (req) =>
          req.clone_path === p
            ? {
                ok: false,
                error: markLauncherCommunicationFailure({
                  code: 'internal',
                  message: '起動係の成功応答が仕様と一致しません',
                }),
              }
            : null;
      },
      reason: 'status_unknown',
    },
    {
      name: '消している途中で止まった（remove_failed）',
      setup: (env, p) => {
        env.launcher.destroyCloneOverride = async (req) =>
          req.clone_path === p
            ? {
                ok: true,
                result: { outcome: 'remove_failed', reason: 'remove_failed', dirty_tracked: false, untracked: false },
              }
            : null;
      },
      reason: 'remove_failed',
    },
  ];
  for (const hc of holdCases) {
    it(`C-12: ${hc.name}のとき、行が discard_hold（${hc.reason}）、hold_seq が1、通知が1件でコマンドの1行を値を埋めて示し、次の走査で呼び直さない`, async () => {
      const env = await makeEnv();
      try {
        const { workNo, buildPath } = await cancelledWithBuildClone(env);
        hc.setup(env, buildPath);
        accepted(await cancel(env, workNo));
        await env.hub.jobs.drainJobs();
        const row = cloneRows(env).find((c) => c.path === buildPath);
        assert.equal(row?.status, 'discard_hold');
        assert.equal(row?.hold_reason, hc.reason);
        assert.equal(row?.hold_seq, 1);
        if (hc.dirty !== undefined) assert.equal(row?.hold_dirty_tracked, hc.dirty);
        if (hc.untracked !== undefined) assert.equal(row?.hold_untracked, hc.untracked);
        if (hc.code !== undefined) {
          assert.equal(opLogs(env, 'clone_discard').find((l) => l.result === 'rejected')?.detail.code, hc.code);
        }
        const notices = supervisorNotices(env, workNo, '破棄保留にしました');
        assert.equal(notices.length, 1);
        if (hc.notice !== undefined) assert.ok(notices[0]?.includes(hc.notice), notices[0]);
        assert.ok(notices[0]?.includes(workNo) && notices[0]?.includes(`clones/${workNo}/`), notices[0]);
        assert.ok(
          notices[0]?.includes(
            `node src/hub/main.ts discard-clone --hub-dir ${env.tmpDir} --hold ${row?.id}:1 --confirmed`,
          ),
          notices[0],
        );
        const callsBefore = destroyCalls(env).filter((c) => c.clone_path === buildPath).length;
        env.hub.jobs.notifyPeriodicScan();
        await env.hub.jobs.drainJobs();
        assert.equal(destroyCalls(env).filter((c) => c.clone_path === buildPath).length, callsBefore);
        // 解除の前は、保留の行が通知と1件ずつ対応する
        assert.equal(supervisorNotices(env, workNo, '破棄保留にしました').length, 1);
      } finally {
        await closeEnv(env);
      }
    });
  }

  // 保留の領域（ハブ機上のコマンドの試験用）。os.tmpdir() の実体の下に 0700 で作る
  async function makeCommandEnv(): Promise<{
    env: Env;
    dir: string;
    d: (cap: { out: string[]; err: string[] }) => CommandDeps;
  }> {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-i51-cmd-')));
    chmodSync(dir, 0o700);
    writeFileSync(path.join(dir, 'hub-config.json'), JSON.stringify(makeTestConfig()), { mode: 0o600 });
    const env = await makeEnv({ tmpDir: dir, dbPath: path.join(dir, 'ledger.db') });
    return {
      env,
      dir,
      d: (cap) => ({
        uidDeps: testUidDeps,
        out: (l) => cap.out.push(l),
        err: (l) => cap.err.push(l),
        now: () => env.clock.now(),
      }),
    };
  }
  const secureLedgerFiles = (dir: string) => {
    for (const f of ['ledger.db', 'ledger.db-wal', 'ledger.db-shm']) {
      try {
        chmodSync(path.join(dir, f), 0o600);
      } catch {
        // ない付随ファイルは無視する
      }
    }
  };

  it('C-12: discard-clone の後の走査で allow_uncommitted: true で呼ばれて discarded になる。破棄が失敗すると再び保留・hold_seq が増え、前のコマンドは拒否される。同じ組の再送は記録を増やさない', async () => {
    const { env, dir, d } = await makeCommandEnv();
    try {
      const { workNo, buildPath } = await cancelledWithBuildClone(env);
      const st = env.launcher.clones.get(buildPath);
      assert.ok(st !== undefined);
      st.untracked = true;
      accepted(await cancel(env, workNo));
      await env.hub.jobs.drainJobs();
      const row1 = cloneRows(env).find((c) => c.path === buildPath);
      assert.equal(row1?.status, 'discard_hold');
      secureLedgerFiles(dir);
      // 構文の誤り（--hub-dir がない行）は終了コード 2
      assert.equal(parseSyntax(['discard-clone', '--hold', `${row1?.id}:1`, '--confirmed']), 'syntax');
      assert.equal(parseSyntax(['discard-clone', '--hub-dir', dir, '--confirmed']), 'syntax');
      assert.equal(parseSyntax(['discard-clone', '--hub-dir', dir, '--hold', '1:1']), 'syntax');
      // 合わない組が1つでもあれば、全部を拒否して何も書かない
      const cap0 = { out: [] as string[], err: [] as string[] };
      assert.equal(
        await runDiscardCloneCommand(
          dir,
          [
            { id: row1?.id ?? 0, seq: 1 },
            { id: 99999, seq: 1 },
          ],
          d(cap0),
        ),
        1,
      );
      assert.match(cap0.err.join('\n'), /99999/);
      assert.equal(cloneRows(env).find((c) => c.path === buildPath)?.released_at, null);
      const cap1 = { out: [] as string[], err: [] as string[] };
      assert.equal(await runDiscardCloneCommand(dir, [{ id: row1?.id ?? 0, seq: 2 }], d(cap1)), 1);
      assert.match(cap1.err.join('\n'), /保留の回が合いません/);
      // 解除
      const cap2 = { out: [] as string[], err: [] as string[] };
      assert.equal(await runDiscardCloneCommand(dir, [{ id: row1?.id ?? 0, seq: 1 }], d(cap2)), 0, cap2.err.join('\n'));
      const rel = cloneRows(env).find((c) => c.path === buildPath);
      assert.notEqual(rel?.released_at, null);
      assert.equal(rel?.released_hold_seq, 1);
      assert.equal(opLogs(env, 'release_clone_hold').length, 1);
      // 同じ組の再送は、前の結果を返し、記録と通知を増やさない
      const noticesBefore = supervisorNotices(env, workNo, '保留を解きました').length;
      const cap3 = { out: [] as string[], err: [] as string[] };
      assert.equal(await runDiscardCloneCommand(dir, [{ id: row1?.id ?? 0, seq: 1 }], d(cap3)), 0);
      assert.equal(opLogs(env, 'release_clone_hold').length, 1);
      assert.equal(supervisorNotices(env, workNo, '保留を解きました').length, noticesBefore);
      // その破棄が失敗する：再び保留（hold_seq が増える）。前のコマンドは効かない
      env.launcher.destroyCloneOverride = async (req) =>
        req.clone_path === buildPath
          ? {
              ok: true,
              result: { outcome: 'remove_failed', reason: 'remove_failed', dirty_tracked: null, untracked: null },
            }
          : null;
      await env.hub.jobs.drainJobs();
      assert.equal(
        destroyCalls(env)
          .filter((c) => c.clone_path === buildPath)
          .at(-1)?.allow_uncommitted,
        true,
      );
      const row2 = cloneRows(env).find((c) => c.path === buildPath);
      assert.equal(row2?.status, 'discard_hold');
      assert.equal(row2?.hold_seq, 2);
      assert.equal(row2?.released_at, null);
      const cap4 = { out: [] as string[], err: [] as string[] };
      assert.equal(await runDiscardCloneCommand(dir, [{ id: row1?.id ?? 0, seq: 1 }], d(cap4)), 1);
      assert.match(cap4.err.join('\n'), /今の回：2/);
      // 新しい組で解くと、破棄できて discarded になる
      env.launcher.destroyCloneOverride = null;
      const cap5 = { out: [] as string[], err: [] as string[] };
      assert.equal(await runDiscardCloneCommand(dir, [{ id: row1?.id ?? 0, seq: 2 }], d(cap5)), 0, cap5.err.join('\n'));
      await env.hub.jobs.drainJobs();
      assert.equal(cloneRows(env).find((c) => c.path === buildPath)?.status, 'discarded');
      assert.equal(env.launcher.clones.has(buildPath), false);
      // 解除済みの後に破棄済みになった組の再送も、前の結果を返す
      const cap6 = { out: [] as string[], err: [] as string[] };
      assert.equal(await runDiscardCloneCommand(dir, [{ id: row1?.id ?? 0, seq: 2 }], d(cap6)), 0);
    } finally {
      await closeEnv(env);
    }
  });

  it('C-12: 保留でない行・終端でないチケット・知らない番号は拒否され、status が今の組を埋めた1行を示し、legacy_terminal は通知されない', async () => {
    const { env, dir, d } = await makeCommandEnv();
    try {
      const { workNo, buildPath } = await cancelledWithBuildClone(env);
      const buildRow = cloneRows(env).find((c) => c.path === buildPath);
      assert.ok(buildRow !== undefined);
      secureLedgerFiles(dir);
      // active の行（保留でない）は解けない
      const cap = { out: [] as string[], err: [] as string[] };
      assert.equal(await runDiscardCloneCommand(dir, [{ id: buildRow.id, seq: 1 }], d(cap)), 1);
      assert.match(cap.err.join('\n'), /破棄保留ではありません/);
      // 保留にする（終端でないチケットなので、create_unknown の保留を直接作って試す）
      const holdSeq = (() => {
        env.hub.db
          .prepare(
            "UPDATE clones SET status = 'discard_hold', hold_seq = 1, hold_at = ?, hold_reason = 'uncommitted' WHERE id = ?",
          )
          .run(env.clock.now(), buildRow.id);
        return 1;
      })();
      secureLedgerFiles(dir);
      const cap2 = { out: [] as string[], err: [] as string[] };
      assert.equal(await runDiscardCloneCommand(dir, [{ id: buildRow.id, seq: holdSeq }], d(cap2)), 1);
      assert.match(cap2.err.join('\n'), /チケットが終了していません/);
      // 終端にした後は、status が今の組を埋めた1行を示す
      accepted(await cancel(env, workNo));
      await env.hub.jobs.drainJobs();
      secureLedgerFiles(dir);
      const out: string[] = [];
      const code = await runStatusCommand(dir, { uidDeps: testUidDeps, out: (l) => out.push(l), err: () => undefined });
      assert.equal(code, 0);
      const text = out.join('\n');
      assert.ok(text.includes('破棄保留の作業クローン（1件）'), text);
      assert.ok(
        text.includes(
          `node src/hub/main.ts discard-clone --hub-dir ${dir} --hold ${buildRow.id}:${holdSeq} --confirmed`,
        ),
        text,
      );
      // legacy_terminal：通知しない（移行の保留に見立てる）
      env.hub.db.prepare("UPDATE clones SET hold_reason = 'legacy_terminal' WHERE id = ?").run(buildRow.id);
      assert.equal(supervisorNotices(env, workNo, 'legacy').length, 0);
      const out2: string[] = [];
      await runStatusCommand(dir, { uidDeps: testUidDeps, out: (l) => out2.push(l), err: () => undefined });
      assert.ok(out2.join('\n').includes('版4より前に終わったチケット'));
    } finally {
      await closeEnv(env);
    }
  });

  it('C-12: 受注者の UID・権限の誤り、承認連鎖が壊れた台帳、版3の台帳では保留を解けない（confirm-ended と同じ部品）', async () => {
    const { env, dir, d } = await makeCommandEnv();
    try {
      const { workNo, buildPath } = await cancelledWithBuildClone(env);
      const buildState = env.launcher.clones.get(buildPath);
      assert.ok(buildState !== undefined);
      buildState.untracked = true;
      accepted(await cancel(env, workNo));
      await env.hub.jobs.drainJobs();
      const row = cloneRows(env).find((c) => c.path === buildPath);
      secureLedgerFiles(dir);
      // 実行者が受注者と同じ UID
      const cap = { out: [] as string[], err: [] as string[] };
      assert.equal(
        await runDiscardCloneCommand(dir, [{ id: row?.id ?? 0, seq: 1 }], {
          ...d(cap),
          uidDeps: { resolveUserUid: () => process.getuid?.() ?? 0 },
        }),
        1,
      );
      assert.ok(cap.err.length > 0);
      // 権限が 0600 でない台帳
      chmodSync(path.join(dir, 'ledger.db'), 0o644);
      const cap2 = { out: [] as string[], err: [] as string[] };
      assert.equal(await runDiscardCloneCommand(dir, [{ id: row?.id ?? 0, seq: 1 }], d(cap2)), 1);
      chmodSync(path.join(dir, 'ledger.db'), 0o600);
      // 承認連鎖が壊れた台帳
      env.hub.db.exec('PRAGMA foreign_keys = OFF;');
      env.hub.db
        .prepare("UPDATE approval_records SET hash = 'x' WHERE seq = (SELECT MIN(seq) FROM approval_records)")
        .run();
      const cap3 = { out: [] as string[], err: [] as string[] };
      assert.equal(await runDiscardCloneCommand(dir, [{ id: row?.id ?? 0, seq: 1 }], d(cap3)), 1);
      assert.match(cap3.err.join('\n'), /承認連鎖|chain/);
      assert.equal(cloneRows(env).find((c) => c.path === buildPath)?.released_at, null);
      // 版3の台帳は開かない
      const v3 = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-i51-v3-')));
      chmodSync(v3, 0o700);
      writeFileSync(path.join(v3, 'hub-config.json'), JSON.stringify(makeTestConfig()), { mode: 0o600 });
      const raw = new DatabaseSync(path.join(v3, 'ledger.db'));
      for (const ddl of ledgerDdlV3()) raw.exec(ddl);
      raw.exec('PRAGMA user_version = 3;');
      raw.close();
      chmodSync(path.join(v3, 'ledger.db'), 0o600);
      const cap4 = { out: [] as string[], err: [] as string[] };
      assert.equal(await runDiscardCloneCommand(v3, [{ id: 1, seq: 1 }], d(cap4)), 1);
      rmSync(v3, { recursive: true, force: true });
    } finally {
      await closeEnv(env);
    }
  });

  it('C-12: discard-clone を --hub-dir なし・--hold なし・--confirmed なしで流すと、実際のコマンドの入口が構文の誤りとして終了コード 2 を返す（台帳に触らない）', async () => {
    const origError = console.error;
    console.error = () => undefined;
    try {
      assert.equal(await runMainCli(['discard-clone', '--hold', '1:1', '--confirmed']), 2);
      assert.equal(await runMainCli(['discard-clone', '--hub-dir', '/nonexistent-hub', '--confirmed']), 2);
      assert.equal(await runMainCli(['discard-clone', '--hub-dir', '/nonexistent-hub', '--hold', '1:1']), 2);
    } finally {
      console.error = origError;
    }
  });

  it('指摘14: 版3の台帳でも status が停止の情報を出し（保留の欄は版4のみ）、起動時に移行した保留の件数が標準出力に出る', async () => {
    const v3 = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-i51-v3s-')));
    try {
      chmodSync(v3, 0o700);
      writeFileSync(path.join(v3, 'hub-config.json'), JSON.stringify(makeTestConfig()), { mode: 0o600 });
      const raw = new DatabaseSync(path.join(v3, 'ledger.db'));
      for (const ddl of ledgerDdlV3()) raw.exec(ddl);
      raw.exec('PRAGMA user_version = 3;');
      raw.close();
      chmodSync(path.join(v3, 'ledger.db'), 0o600);
      const out: string[] = [];
      const err: string[] = [];
      const code = await runStatusCommand(v3, {
        uidDeps: testUidDeps,
        out: (l) => out.push(l),
        err: (l) => err.push(l),
      });
      assert.equal(code, 0, err.join('\n'));
      const text = out.join('\n');
      assert.match(text, /終了未確認: なし/);
      assert.match(text, /台帳が版3のため/);
    } finally {
      rmSync(v3, { recursive: true, force: true });
    }

    const env = await makeEnv();
    try {
      const none: string[] = [];
      reportLegacyHoldsAtStartup(env.hub.db, (l) => none.push(l));
      assert.deepEqual(none, []);
      const { workNo, buildPath } = await cancelledWithBuildClone(env);
      accepted(await cancel(env, workNo));
      await env.hub.jobs.drainJobs();
      env.hub.db
        .prepare(
          "UPDATE clones SET status = 'discard_hold', discarded_at = NULL, hold_seq = 1, hold_at = ?, hold_reason = 'legacy_terminal' WHERE path = ?",
        )
        .run(env.clock.now(), buildPath);
      const lines: string[] = [];
      reportLegacyHoldsAtStartup(env.hub.db, (l) => lines.push(l));
      assert.equal(lines.length, 1);
      assert.match(lines[0] ?? '', /legacy_terminal.*1件/);
    } finally {
      await closeEnv(env);
    }
  });

  it('C-18: 破棄の operation_in_progress では、行が変わらず、保留にならず、通知が出ず、30秒の前の走査では呼ばれず、30秒の後の走査で呼び直される', async () => {
    let nowMs = 1_000_000;
    const env = await makeEnv({ nowMs: () => nowMs });
    try {
      const { workNo, buildPath } = await cancelledWithBuildClone(env);
      let busy = true;
      env.launcher.destroyCloneOverride = async (req) =>
        busy && req.clone_path === buildPath
          ? {
              ok: false,
              error: { code: 'precondition', message: '同じ場所で前の操作が続いています（operation_in_progress）' },
            }
          : null;
      accepted(await cancel(env, workNo));
      await env.hub.jobs.drainJobs();
      const count = () => destroyCalls(env).filter((c) => c.clone_path === buildPath).length;
      assert.equal(count(), 1);
      const row = cloneRows(env).find((c) => c.path === buildPath);
      assert.equal(row?.status, 'active');
      assert.equal(row?.hold_seq, 0);
      assert.equal(supervisorNotices(env, workNo, '破棄保留').length, 0);
      assert.equal(opLogs(env, 'clone_discard_started').filter((l) => l.target === `clone:${row?.id}`).length, 1);
      // 30秒の前の走査では呼ばれない
      nowMs += 29_000;
      env.hub.jobs.notifyPeriodicScan();
      await env.hub.jobs.drainJobs();
      assert.equal(count(), 1);
      // 30秒の後の走査で呼び直され、今度は消える。開始の記録と結果の記録が組で残る
      nowMs += 2_000;
      busy = false;
      env.hub.jobs.notifyPeriodicScan();
      await env.hub.jobs.drainJobs();
      assert.equal(count(), 2);
      assert.equal(cloneRows(env).find((c) => c.path === buildPath)?.status, 'discarded');
      assert.equal(opLogs(env, 'clone_discard_started').filter((l) => l.target === `clone:${row?.id}`).length, 2);
      const inProgress = opLogs(env, 'clone_discard').filter((l) => l.detail.condition === 'operation_in_progress');
      assert.equal(inProgress.length, 1);
    } finally {
      await closeEnv(env);
    }
  });

  it('C-05: 古い起動係が破棄に未知の操作名の invalid_input を返すと、行を変えず保留にせず、通知がその運転で1件だけ出て、走査が止まる。新しい起動係に替えて開き直すと、解いていない行は allow_uncommitted: false、解いた行は true で呼ばれる', async () => {
    const { env: env1, dir } = await makeRestartable();
    let env2: Env | null = null;
    try {
      const { workNo, buildPath } = await cancelledWithBuildClone(env1);
      const buildRow = cloneRows(env1).find((c) => c.path === buildPath);
      assert.ok(buildRow !== undefined);
      // 保留を解いた行（released_hold_seq = hold_seq）を、設計の枠の行に用意する
      const designSlot = slotIdOf(env1, workNo, 'design');
      const designRow = cloneRows(env1).find((c) => c.slot_id === designSlot);
      assert.ok(designRow !== undefined);
      env1.hub.db
        .prepare(
          "UPDATE clones SET status = 'discard_hold', hold_seq = 1, hold_at = ?, hold_reason = 'uncommitted', released_at = ?, released_by_uid = 501, released_hold_seq = 1 WHERE id = ?",
        )
        .run(env1.clock.now(), env1.clock.now(), designRow.id);
      env1.launcher.destroyCloneOverride = async () => ({
        ok: false,
        error: { code: 'invalid_input', message: '未知の操作名です' },
      });
      accepted(await cancel(env1, workNo));
      await env1.hub.jobs.drainJobs();
      env1.hub.jobs.notifyPeriodicScan();
      await env1.hub.jobs.drainJobs();
      assert.equal(destroyCalls(env1).length, 1, '最初の拒否で走査を止める');
      assert.equal(supervisorNotices(env1, workNo, '起動係が古いので作業クローンの破棄を止めています').length, 1);
      for (const c of cloneRows(env1)) {
        if (c.id === buildRow.id) assert.equal(c.status, 'active');
        assert.equal(c.hold_seq, c.id === designRow.id ? 1 : 0, '保留にしていない（hold_seq が変わらない）');
      }
      await closeEnv(env1, false);
      // 新しい起動係で開き直す
      env2 = await restart(env1, 1, { launcherCarry: new FakeLauncherPort(env1.git) });
      for (const c of cloneRows(env2)) {
        env2.launcher.clones.set(c.path, { head: COMMIT_BUILD_1, branch: 'x', dirty: false });
      }
      await env2.hub.jobs.drainJobs();
      const calls = destroyCalls(env2);
      assert.equal(calls.find((c) => c.clone_path === buildPath)?.allow_uncommitted, false);
      assert.equal(calls.find((c) => c.clone_path === designRow.path)?.allow_uncommitted, true);
      for (const c of cloneRows(env2)) assert.equal(c.hold_seq, c.id === designRow.id ? 1 : 0);
    } finally {
      if (env2 !== null) await closeEnv(env2, false);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C-15: destroy-clone の応答の前にハブが止まると、次の運転で同じ行がもう一度処理される', async () => {
    const { env: env1, dir } = await makeRestartable();
    let env2: Env | null = null;
    let release: () => void = () => undefined;
    try {
      const { workNo, buildPath } = await cancelledWithBuildClone(env1);
      const gate = new Promise<void>((r) => {
        release = r;
      });
      env1.launcher.destroyCloneOverride = async (req) => {
        if (req.clone_path === buildPath) await gate;
        return null;
      };
      accepted(await cancel(env1, workNo));
      await waitUntil(() => {
        env1.hub.jobs.notifyPeriodicScan();
        return destroyCalls(env1).some((c) => c.clone_path === buildPath);
      });
      const started1 = opLogs(env1, 'clone_discard_started').length;
      env2 = await restart(env1, 1, { launcherCarry: new FakeLauncherPort(env1.git) });
      env2.launcher.clones.set(buildPath, { head: COMMIT_BUILD_1, branch: 'x', dirty: false });
      await env2.hub.jobs.drainJobs();
      assert.equal(destroyCalls(env2).filter((c) => c.clone_path === buildPath).length, 1);
      assert.equal(opLogs(env2, 'clone_discard_started').length, started1 + 1);
      assert.equal(cloneRows(env2).find((c) => c.path === buildPath)?.status, 'discarded');
    } finally {
      release();
      if (env2 !== null) await closeEnv(env2, false);
      await closeEnv(env1, false);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C-15: 計画停止の待機中は片付けの走査が始まらず、始めていた破棄の結果は記録され、次の運転で残りが1回ずつ処理される', async () => {
    const { env: env1, dir } = await makeRestartable();
    let env2: Env | null = null;
    let release: () => void = () => undefined;
    try {
      const { workNo, buildPath } = await cancelledWithBuildClone(env1);
      const designRow = cloneRows(env1).find((c) => c.slot_id === slotIdOf(env1, workNo, 'design'));
      assert.ok(designRow !== undefined);
      const buildRow = cloneRows(env1).find((c) => c.path === buildPath);
      assert.ok(buildRow !== undefined);
      // id の小さい行（設計の枠）が先に呼ばれ、その応答を止める
      assert.ok(designRow.id < buildRow.id);
      const gate = new Promise<void>((r) => {
        release = r;
      });
      env1.launcher.destroyCloneOverride = async (req) => {
        if (req.clone_path === designRow.path) await gate;
        return null;
      };
      accepted(await cancel(env1, workNo));
      await waitUntil(() => {
        env1.hub.jobs.notifyPeriodicScan();
        return destroyCalls(env1).some((c) => c.clone_path === designRow.path);
      });
      // 呼出しの途中で計画停止に入る
      const drain = env1.hub.requestDrain();
      assert.ok(drain.snapshot !== null);
      assert.equal(env1.hub.runState(), 'draining');
      release();
      // 始めていた呼出しの結果は、待機中でも記録される
      await waitUntil(() => cloneRows(env1).find((c) => c.id === designRow.id)?.status === 'discarded');
      // 待機中は、残りの行へも新しい走査でも呼ばない
      for (let i = 0; i < 3; i++) {
        env1.hub.jobs.notifyPeriodicScan();
        env1.hub.jobs.notifyDiscardScanner();
        await sleep(30);
      }
      await env1.hub.jobs.drainJobs();
      assert.deepEqual(
        destroyCalls(env1).map((c) => c.clone_path),
        [designRow.path],
        '待機中に始まった呼出しは、止めておいた1件だけ',
      );
      assert.equal(cloneRows(env1).find((c) => c.id === buildRow.id)?.status, 'active');
      assert.equal(opLogs(env1, 'clone_discard_started').length, 1);
      assert.equal(opLogs(env1, 'clone_discard').filter((l) => l.result === 'accepted').length, 1);

      // 次の運転：残りの1行だけが、1回だけ処理される（済んだ行は呼ばない）
      env2 = await restart(env1, 1, { launcherCarry: new FakeLauncherPort(env1.git) });
      env2.launcher.clones.set(buildPath, { head: COMMIT_BUILD_1, branch: 'x', dirty: false });
      await env2.hub.jobs.drainJobs();
      env2.hub.jobs.notifyPeriodicScan();
      await env2.hub.jobs.drainJobs();
      assert.deepEqual(
        destroyCalls(env2).map((c) => c.clone_path),
        [buildPath],
      );
      assert.equal(cloneRows(env2).find((c) => c.id === buildRow.id)?.status, 'discarded');
      assert.equal(cloneRows(env2).find((c) => c.id === designRow.id)?.status, 'discarded');
    } finally {
      release();
      if (env2 !== null) await closeEnv(env2, false);
      await closeEnv(env1, false);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('C-15: 準備の鍵を取れないチケットの行は飛ばされ、同じ周期でほかのチケットの行が処理され、鍵が放された次の周期で拾われる', async () => {
    const env = await makeEnv();
    let releaseKey: (() => void) | null = null;
    try {
      const b = await toBuilding(env);
      // b の準備の鍵を、準備の外から持たせておく
      releaseKey = await env.hub.jobs.acquirePrepLock(b.workNo);
      const c = await toBuilding(env);
      assert.notEqual(c.workNo, b.workNo);
      accepted(await cancel(env, b.workNo));
      accepted(await cancel(env, c.workNo));
      const pathsOf = (workNo: WorkNo): string[] =>
        cloneRows(env)
          .filter((r) => r.slot_id === slotIdOf(env, workNo, 'design') || r.slot_id === slotIdOf(env, workNo, 'build'))
          .map((r) => r.path);
      const bPaths = pathsOf(b.workNo);
      const cPaths = pathsOf(c.workNo);
      // b の準備の鍵を持たれている間、b の参照の消去も待つので、drainJobs は使わず、走査を促して待つ
      await waitUntil(() => {
        env.hub.jobs.notifyPeriodicScan();
        return cPaths.every((p) => destroyCalls(env).some((x) => x.clone_path === p));
      });
      const called = destroyCalls(env).map((x) => x.clone_path);
      for (const p of bPaths) assert.equal(called.includes(p), false, '鍵を取れない行は呼ばない');
      for (const p of cPaths) assert.equal(called.includes(p), true, 'ほかのチケットの行は同じ周期で処理される');
      // 鍵が放された次の周期で拾われる
      releaseKey();
      releaseKey = null;
      await waitUntil(() => {
        env.hub.jobs.notifyPeriodicScan();
        return bPaths.every((p) => destroyCalls(env).some((x) => x.clone_path === p));
      });
      await env.hub.jobs.drainJobs();
      const called2 = destroyCalls(env).map((x) => x.clone_path);
      for (const p of bPaths) assert.equal(called2.filter((x) => x === p).length, 1);
    } finally {
      releaseKey?.();
      await closeEnv(env);
    }
  });
});

describe('Issue 51 C-13：起動の前の失敗の扱い（#36）', () => {
  it('C-13: 状態遷移による予約で、写しへの送付の失敗が一時停止（cli_failure、通知1件、予約の取消し）になり、再開の判子でやり直して起動まで進む', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      env.git.failNextSendToMirror = true;
      await proposeRoster(env, workNo);
      const t = ticketOf(env, workNo);
      assert.equal(t.state, 'paused');
      assert.equal(t.pause_reasons_json, '["cli_failure"]');
      assert.equal(noticeCount(env, workNo, 'チケットを一時停止しました（理由：cli_failure'), 1);
      assert.equal(transitionCount(env, workNo, 20, 'hub_pause'), 1);
      const reservations = env.hub.db.prepare('SELECT status, close_reason FROM launch_reservations').all() as Array<{
        status: string;
        close_reason: string | null;
      }>;
      assert.deepEqual(
        reservations.map((r) => ({ ...r })),
        [{ status: 'cancelled', close_reason: 'failure_pause' }],
      );
      assert.equal(launchesOf(env, workNo).length, 0);
      accepted(await resumeWithCheck(env, workNo));
      await env.hub.jobs.drainJobs();
      assert.equal(launchesOfPhase(env, workNo, 'design').length, 1);
    } finally {
      await closeEnv(env);
    }
  });

  it('C-13: 状態遷移による予約で、起点の決定の失敗が一時停止になり、通知が1件出て、操作記録に残り、再開でやり直せる', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      env.hub.db.prepare("UPDATE posts SET refs_json = '[]' WHERE kind = 'order'").run();
      await proposeRoster(env, workNo);
      const t = ticketOf(env, workNo);
      assert.equal(t.state, 'paused');
      assert.equal(t.pause_reasons_json, '["cli_failure"]');
      assert.equal(noticeCount(env, workNo, '起点コミットを決められなかった'), 1);
      const logs = opLogs(env, 'resolve_start_commit');
      assert.equal(logs.length, 1);
      assert.equal(logs[0]?.result, 'rejected');
      assert.equal(logs[0]?.detail.condition, 'start_commit_missing');
      assert.equal(launchesOf(env, workNo).length, 0);
    } finally {
      await closeEnv(env);
    }
  });

  it('C-13: 起こす仕事の予約（回答の起動）では、写しへの送付・起点の決定の失敗とも、通知だけでチケットの状態が変わらない', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      await proposeRoster(env, workNo);
      await deliverDesign(env, workNo);
      const state = ticketOf(env, workNo).state;
      const ask = async (k: string) =>
        await callMcpTool(env.orch.client, 'post_message', {
          idempotency_key: key(env, k),
          work_no: workNo,
          kind: 'question',
          to: ['design'],
          summary: '質問',
        });
      env.git.failNextSendToMirror = true;
      assert.equal((await ask('q1')).outcome, 'accepted');
      await env.hub.jobs.drainJobs();
      assert.equal(ticketOf(env, workNo).state, state);
      assert.equal(transitionCount(env, workNo, 20), 0);
      const sendNotices = noticeSummaries(env, workNo, 'mirror_send_failed');
      assert.equal(sendNotices.length, 1);
      assert.ok(sendNotices[0]?.includes('質問した担当に、もう一度投稿させると、起動をやり直します'));
      // 起点の決定の失敗：作業ブランチと発注の基底の両方を消す
      env.git.branches.delete(`noraneko/${workNo}`);
      env.hub.db.prepare("UPDATE posts SET refs_json = '[]' WHERE kind = 'order'").run();
      assert.equal((await ask('q2')).outcome, 'accepted');
      await env.hub.jobs.drainJobs();
      assert.equal(ticketOf(env, workNo).state, state);
      assert.equal(noticeSummaries(env, workNo, '起点コミットを決められなかった').length, 1);
      assert.equal(transitionCount(env, workNo, 20), 0);
    } finally {
      await closeEnv(env);
    }
  });

  it('指摘13: 起点の決定が例外になっても、起点なしと同じ経路で一時停止・通知・予約の閉鎖に進む', async () => {
    const env = await makeEnv();
    try {
      const workNo = await openTicket(env);
      env.git.branchHead = async () => {
        throw new Error('シンボリック参照');
      };
      await proposeRoster(env, workNo);
      const t = ticketOf(env, workNo);
      assert.equal(t.state, 'paused');
      assert.equal(t.pause_reasons_json, '["cli_failure"]');
      assert.equal(noticeCount(env, workNo, '起点コミットを決められなかった'), 1);
      assert.equal(opLogs(env, 'resolve_start_commit')[0]?.detail.condition, 'start_commit_missing');
      const reservations = env.hub.db.prepare('SELECT status FROM launch_reservations').all() as Array<{
        status: string;
      }>;
      assert.ok(reservations.length > 0 && reservations.every((r) => r.status !== 'waiting'));
    } finally {
      await closeEnv(env);
    }
  });
});

describe('Issue 51 指摘10・11：回答だけの起動と、計画停止の待機中の作成', () => {
  it('指摘10: 検収の枠の回答だけの起動は、前のクローンを作り直さず（変更を捨てず）、新しいクローンを作る', async () => {
    const env = await makeEnv();
    try {
      const { workNo } = await toAccepting(env);
      await failVerdict(env, workNo);
      const acceptSlot = slotIdOf(env, workNo, 'accept');
      const before = cloneRows(env).find((c) => c.slot_id === acceptSlot && c.status === 'active');
      assert.ok(before !== undefined);
      const st = env.launcher.clones.get(before.path);
      assert.ok(st !== undefined);
      st.dirty = true;
      const rebuildsBefore = env.launcher.calls.filter((c) => c.op === 'rebuildClone').length;
      const q = await callMcpTool(env.orch.client, 'post_message', {
        idempotency_key: key(env, 'q-accept'),
        work_no: workNo,
        kind: 'question',
        to: ['accept'],
        summary: '指摘の理由は',
      });
      assert.equal(q.outcome, 'accepted');
      await env.hub.jobs.drainJobs();
      const answers = launchesOfPhase(env, workNo, 'accept');
      assert.equal(answers.length, 2);
      assert.equal(
        env.launcher.calls.filter((c) => c.op === 'rebuildClone').length,
        rebuildsBefore,
        '回答だけの起動では作り直さない',
      );
      const rows = cloneRows(env).filter((c) => c.slot_id === acceptSlot);
      assert.equal(rows.find((c) => c.id === before.id)?.status, 'superseded');
      assert.equal(rows.find((c) => c.id === before.id)?.rebuild_count, 0);
      assert.equal(rows.filter((c) => c.status === 'active').length, 1);
      assert.equal(env.launcher.clones.get(before.path)?.dirty, true, '前のクローンの変更は残る');
    } finally {
      await closeEnv(env);
    }
  });

  it('指摘11: 写しへの送付の応答の前に計画停止の待機に入ると、送付が成功しても新しいクローンを作らず、予約を持ち越す', async () => {
    const env = await makeEnv();
    let release: () => void = () => undefined;
    try {
      const workNo = await openTicket(env);
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const orig = env.git.sendToMirror.bind(env.git);
      let entered = false;
      env.git.sendToMirror = async (req) => {
        entered = true;
        await gate;
        return orig(req);
      };
      await proposeRosterOnly(env, workNo);
      await waitUntil(() => entered);
      const drain = env.hub.requestDrain();
      assert.ok(drain.snapshot !== null);
      release();
      await env.hub.jobs.drainJobs();
      assert.equal(env.launcher.calls.filter((c) => c.op === 'createClone').length, 0);
      assert.equal(cloneRows(env).length, 0);
      const waiting = env.hub.db
        .prepare("SELECT COUNT(*) AS n FROM launch_reservations WHERE status = 'waiting'")
        .get() as { n: number };
      assert.ok(waiting.n >= 1, '予約は次の運転へ持ち越す');
    } finally {
      release();
      await closeEnv(env);
    }
  });
});

describe('Issue 51 C-14：判子の画面と通知の未追跡のファイル', () => {
  it('C-14: stamp-check が枠ごとに dirty と untracked を返し、通知の文に「未追跡のファイル：あり・なし・確かめられない」が出て、ファイル名が出ず、承認記録に untracked が入る。取消し・再開の文が 2.10 のとおり', async () => {
    const env = await makeEnv();
    try {
      const { workNo, build } = await toBuilding(env);
      const buildSlot = slotIdOf(env, workNo, 'build');
      const buildPath = cloneRows(env).find((c) => c.slot_id === buildSlot)?.path ?? '';
      const st = env.launcher.clones.get(buildPath);
      assert.ok(st !== undefined);
      st.untracked = true;
      // 設計の枠の応答は untracked を持たない（古い起動係）
      const designPath = cloneRows(env).find((c) => c.slot_id === slotIdOf(env, workNo, 'design'))?.path ?? '';
      env.launcher.cloneStatusOverride = async (req) =>
        req.clone_path === designPath
          ? {
              ok: true,
              result: { head: COMMIT_DESIGN_1, branch: 'b', dirty_tracked: false } satisfies CloneStatusResult,
            }
          : null;
      const check = readOut(await env.hub.stamps.getStampCheck(workNo));
      const byPhase = (p: string) => check.clones.find((c) => c.phase === p);
      assert.deepEqual(byPhase('build'), { phase: 'build', dirty: false, untracked: true });
      assert.deepEqual(byPhase('design'), { phase: 'design', dirty: false, untracked: null });
      assert.deepEqual(byPhase('accept'), { phase: 'accept', dirty: null, untracked: null });
      // 一時停止 → 再開（再開の文は設計・製造の枠と検収の枠で言い分ける）
      await finishLaunch(env, build, 1);
      accepted(await resumeWithCheck(env, workNo));
      const resumeNotice = noticeSummaries(env, workNo, '監督の指令で再開しました')[0] ?? '';
      assert.ok(resumeNotice.includes('未追跡のファイル：あり'), resumeNotice);
      assert.ok(resumeNotice.includes('未追跡のファイル：確かめられない'), resumeNotice);
      assert.ok(resumeNotice.includes('前の作業クローンは残し、完了・取消しのときに破棄します'), resumeNotice);
      assert.ok(
        resumeNotice.includes(
          '検収の作業クローンは、次の起動のときに作り直し、残っていた変更は捨てます（有無だけを記録します）',
        ),
        resumeNotice,
      );
      assert.ok(!resumeNotice.includes('前の作業クローンは残っています'));
      const rec = env.hub.db.prepare("SELECT input_json FROM approval_records WHERE kind = 'resume_command'").get() as {
        input_json: string;
      };
      assert.ok(
        (JSON.parse(rec.input_json) as { shown_clones: Array<{ untracked: unknown }> }).shown_clones.every(
          (c) => 'untracked' in c,
        ),
      );
      // 取り消し
      await env.hub.jobs.drainJobs();
      accepted(await cancel(env, workNo));
      const cancelNotice = noticeSummaries(env, workNo, '監督の指令で取り消しました')[0] ?? '';
      assert.ok(cancelNotice.includes('未追跡のファイル：'), cancelNotice);
      assert.ok(
        cancelNotice.includes(
          '作業クローンは、担当の終了の後に、前の世代も含めて破棄します。未コミットの差分・未追跡のファイルがあるものは破棄保留にして知らせます。本線の作業ブランチは残します',
        ),
        cancelNotice,
      );
      assert.ok(!cancelNotice.includes('残しています'));
    } finally {
      await closeEnv(env);
    }
  });
});

describe('Issue 51 C-17：写しの参照と取消しの順序（準備の鍵）', () => {
  it('C-17: 起動の準備が権限の確認を待っている間に取消しを確定させ、参照の消去を先に済ませると、写しへの送付が呼ばれず、写しに参照が残らない', async () => {
    const env = await makeEnv();
    try {
      let open: () => void = () => undefined;
      const gate = new Promise<void>((r) => {
        open = r;
      });
      const origVerify = env.launcher.verifyAccess.bind(env.launcher);
      env.launcher.verifyAccess = async (req) => {
        await gate;
        return await origVerify(req);
      };
      const workNo = await openTicket(env);
      await proposeRosterOnly(env, workNo);
      await sleep(30);
      accepted(await cancel(env, workNo));
      await waitUntil(() => env.git.calls.some((c) => c.op === 'deleteMirrorRefs' && c.detail?.work_no === workNo));
      open();
      await env.hub.jobs.drainJobs();
      assert.equal(env.git.calls.filter((c) => c.op === 'sendToMirror').length, 0);
      assert.equal(env.launcher.calls.filter((c) => c.op === 'createClone').length, 0);
      assert.equal([...env.git.mirrorRefs.keys()].filter((r) => r.includes(workNo)).length, 0);
      assert.equal(launchesOf(env, workNo).length, 0);
    } finally {
      await closeEnv(env);
    }
  });

  it('C-17: 送付が先に鍵を取ると、送付の後に消去が走り、参照が残らない', async () => {
    const env = await makeEnv();
    try {
      let open: () => void = () => undefined;
      const gate = new Promise<void>((r) => {
        open = r;
      });
      const origSend = env.git.sendToMirror.bind(env.git);
      let sendStarted = false;
      env.git.sendToMirror = async (req) => {
        sendStarted = true;
        await gate;
        return await origSend(req);
      };
      const workNo = await openTicket(env);
      await proposeRosterOnly(env, workNo);
      await waitUntil(() => sendStarted);
      accepted(await cancel(env, workNo));
      await sleep(50);
      assert.equal(env.git.calls.filter((c) => c.op === 'deleteMirrorRefs').length, 0, '送付の間は消去が待つ');
      open();
      await env.hub.jobs.drainJobs();
      const ops = env.git.calls.map((c) => c.op);
      assert.ok(ops.indexOf('sendToMirror') < ops.indexOf('deleteMirrorRefs'));
      assert.equal([...env.git.mirrorRefs.keys()].filter((r) => r.includes(workNo)).length, 0);
    } finally {
      await closeEnv(env);
    }
  });

  it('C-17: 送付の後、create-clone の応答を止めている間に取消しを確定させ、担当の終了の条件を満たした状態で走査を回しても、準備が鍵を放すまで destroy-clone は呼ばれず、放した後にその行へ1回だけ呼ばれる', async () => {
    const env = await makeEnv();
    try {
      const { workNo } = await toBuilding(env);
      await finishLaunch(env, recOf(env, workNo, 'build'), 1);
      let open: () => void = () => undefined;
      const gate = new Promise<void>((r) => {
        open = r;
      });
      const origCreate = env.launcher.createClone.bind(env.launcher);
      let held = false;
      let heldPath = '';
      env.launcher.createClone = async (req) => {
        held = true;
        heldPath = req.clone_path;
        await gate;
        return await origCreate(req);
      };
      accepted(await resumeWithCheck(env, workNo));
      await waitUntil(() => held);
      accepted(await cancel(env, workNo));
      await sleep(30);
      env.hub.jobs.notifyPeriodicScan();
      await sleep(80);
      assert.equal(destroyCalls(env).length, 0, '準備が鍵を持っている間は破棄しない');
      open();
      await env.hub.jobs.drainJobs();
      const rows = cloneRows(env);
      const calls = destroyCalls(env);
      assert.equal(calls.length, rows.filter((c) => c.status === 'discarded').length);
      assert.equal(new Set(calls.map((c) => c.clone_path)).size, calls.length, '同じ行へ重ねて呼ばない');
      // 両方0件でも通らないように、準備していた行を指名して、1回だけ呼ばれ、破棄済みになったことを確かめる
      assert.notEqual(heldPath, '');
      assert.equal(calls.filter((c) => c.clone_path === heldPath).length, 1);
      assert.equal(rows.find((c) => c.path === heldPath)?.status, 'discarded');
      assert.equal(launchesOfPhase(env, workNo, 'build').length, 1, '準備は起動記録を作らずに閉じた');
    } finally {
      await closeEnv(env);
    }
  });

  it('C-17: 納品後処理の検査の前の送付が先に鍵を取ると、取消しの参照の消去は送付の後に走り、参照が残らない', async () => {
    const env = await makeEnv();
    try {
      const { workNo } = await toBuilding(env);
      let open: () => void = () => undefined;
      const gate = new Promise<void>((r) => {
        open = r;
      });
      const origSend = env.git.sendToMirror.bind(env.git);
      let checksSendStarted = false;
      env.git.sendToMirror = async (req) => {
        if (req.ref === `refs/noraneko/checks/${workNo}`) {
          checksSendStarted = true;
          await gate;
        }
        return await origSend(req);
      };
      await submitBuild(env, workNo);
      await waitUntil(() => checksSendStarted);
      accepted(await cancel(env, workNo));
      await sleep(50);
      assert.equal(env.git.calls.filter((c) => c.op === 'deleteMirrorRefs').length, 0, '送付の間は消去が待つ');
      open();
      await env.hub.jobs.drainJobs();
      const ops = env.git.calls.map((c) => c.op);
      const lastSend = ops.lastIndexOf('sendToMirror');
      const firstDelete = ops.indexOf('deleteMirrorRefs');
      assert.ok(lastSend >= 0 && firstDelete > lastSend, `送付の後に消去が走る: ${ops.join(',')}`);
      assert.equal([...env.git.mirrorRefs.keys()].filter((r) => r.includes(workNo)).length, 0);
    } finally {
      await closeEnv(env);
    }
  });

  it('C-17: 納品後処理が送付の前に待っている間に取消しを確定させ、参照の消去を先に済ませると、検査の前の送付は呼ばれず、写しに参照が残らない', async () => {
    const env = await makeEnv();
    try {
      const { workNo } = await toBuilding(env);
      let open: () => void = () => undefined;
      env.git.advanceWorkBranchGate = new Promise<void>((r) => {
        open = r;
      });
      await submitBuild(env, workNo);
      await waitUntil(() => env.git.calls.some((c) => c.op === 'advanceWorkBranch'));
      accepted(await cancel(env, workNo));
      await waitUntil(() => env.git.calls.some((c) => c.op === 'deleteMirrorRefs' && c.detail?.work_no === workNo));
      open();
      await env.hub.jobs.drainJobs();
      const checksSends = env.git.calls.filter(
        (c) => c.op === 'sendToMirror' && c.detail?.ref === `refs/noraneko/checks/${workNo}`,
      );
      assert.equal(checksSends.length, 0, '取消しの後は、検査の前の送付をしない');
      assert.equal([...env.git.mirrorRefs.keys()].filter((r) => r.includes(workNo)).length, 0);
    } finally {
      await closeEnv(env);
    }
  });
});

describe('Issue 51 C-03：ハブの起動のときの作業クローンの一覧', () => {
  const clonesDir = '/work/clones';
  function ledgerWith(rows: Array<{ path: string; status: string }>): DatabaseSync {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE clones (path TEXT, status TEXT)');
    for (const r of rows) db.prepare('INSERT INTO clones (path, status) VALUES (?, ?)').run(r.path, r.status);
    return db;
  }

  it('C-03（a）時間切れ：応答しない起動係で、10秒の上限を渡し、時間切れと分かる1行を出して、起動を続ける', async () => {
    const db = ledgerWith([]);
    const launcher = new FakeLauncherPort(new FakeHubGitPort());
    let seen: unknown = null;
    launcher.listOverride = async (_req, options) => {
      seen = options;
      return { ok: false, error: { code: 'internal', message: LAUNCHER_TIMEOUT_MESSAGE } };
    };
    const lines: string[] = [];
    await reportClonesAtStartup({ db, launcher, clonesDir, log: (l) => lines.push(l) });
    assert.deepEqual(seen, { timeoutMs: 10_000 });
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? '', /時間切れ/);
    // 例外・失敗でも1行で続く
    launcher.listOverride = async () => {
      throw new Error('例外');
    };
    const lines2: string[] = [];
    await reportClonesAtStartup({ db, launcher, clonesDir, log: (l) => lines2.push(l) });
    assert.equal(lines2.length, 1);
  });

  it('C-03（b）件数の打切り：truncated の応答で「2000件以上（打切り）」と「少なくとも n 件」が出て、起動を続ける', async () => {
    const db = ledgerWith([]);
    const launcher = new FakeLauncherPort(new FakeHubGitPort());
    launcher.listOverride = async () => ({
      ok: true,
      result: {
        kind: 'clones',
        entries: Array.from({ length: 2000 }, (_, i) => ({ name: `NRK-0000001/x${i}`, kind: 'clone' as const })),
        truncated: true,
      },
    });
    const lines: string[] = [];
    await reportClonesAtStartup({ db, launcher, clonesDir, log: (l) => lines.push(l) });
    const text = lines.join('\n');
    assert.match(text, /2000件以上（打切り）/);
    assert.match(text, /少なくとも 2000件/);
  });

  it('C-03: ハブの起動（startMain）で、起動係の一覧が失敗・時間切れ・打切りでも、起動は続いて通常運転に入り、出力に1行ずつ出る', async () => {
    const freePort = async (): Promise<number> =>
      await new Promise<number>((resolve, reject) => {
        const srv = createNetServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
          const addr = srv.address();
          const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
          srv.close(() => resolve(port));
        });
      });
    const cases: Array<{
      name: string;
      list: Parameters<FakeLauncherPort['listOverride'] extends infer F ? (f: NonNullable<F>) => void : never>[0];
      pattern: RegExp;
    }> = [
      {
        name: '時間切れ',
        list: async () => ({ ok: false, error: { code: 'internal', message: LAUNCHER_TIMEOUT_MESSAGE } }),
        pattern: /時間切れ/,
      },
      {
        name: '失敗',
        list: async () => ({ ok: false, error: { code: 'git_failed', message: '失敗' } }),
        pattern: /取得に失敗/,
      },
      {
        name: '打切り',
        list: async () => ({
          ok: true,
          result: { kind: 'clones', entries: [{ name: 'NRK-0000001/stray', kind: 'clone' }], truncated: true },
        }),
        pattern: /台帳にない名前が少なくとも 1件/,
      },
    ];
    for (const c of cases) {
      const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'noraneko-i51-boot-')));
      chmodSync(dir, 0o700);
      writeFileSync(
        path.join(dir, 'hub-config.json'),
        JSON.stringify(makeTestConfig({ mcp_port: await freePort(), ui_port: await freePort() })),
        { mode: 0o600 },
      );
      writeFileSync(path.join(dir, 'orchestrator-token'), 'issue51-boot-orch\n', { mode: 0o600 });
      writeFileSync(path.join(dir, 'passphrase'), 'bootpass0001\n', { mode: 0o600 });
      const git = new FakeHubGitPort();
      const launcher = new FakeLauncherPort(git);
      launcher.listOverride = c.list;
      const lines: string[] = [];
      const handle = await startMain({
        hubDir: dir,
        git,
        launcher,
        uidDeps: testUidDeps,
        workerRuntime: createTestWorkerRuntime(dir),
        startUi: async () => async () => undefined,
        startPeriodicMergeCheck: false,
        startupOutput: (l) => lines.push(l),
      });
      try {
        assert.equal(handle.hub.runState(), 'running', c.name);
        assert.ok(
          lines.some((l) => c.pattern.test(l)),
          `${c.name}: ${lines.join('|')}`,
        );
      } finally {
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('C-03（c）台帳との照合：台帳にない名前と、台帳で破棄済みの行と同じ名前が、それぞれ別に数と名前で出る', async () => {
    const db = ledgerWith([
      { path: `${clonesDir}/NRK-0000001/known`, status: 'active' },
      { path: `${clonesDir}/NRK-0000001/gone`, status: 'discarded' },
    ]);
    const launcher = new FakeLauncherPort(new FakeHubGitPort());
    launcher.listOverride = async () => ({
      ok: true,
      result: {
        kind: 'clones',
        entries: [
          { name: 'NRK-0000001/known', kind: 'clone' },
          { name: 'NRK-0000001/gone', kind: 'clone' },
          { name: 'NRK-0000009/stray', kind: 'clone' },
          { name: 'verify-old', kind: 'depth1' },
        ],
        truncated: false,
      },
    });
    const lines: string[] = [];
    await reportClonesAtStartup({ db, launcher, clonesDir, log: (l) => lines.push(l) });
    const stray = lines.find((l) => l.includes('台帳にない名前'));
    const goneLine = lines.find((l) => l.includes('台帳で破棄済みの行と同じ名前'));
    assert.ok(stray?.includes('2件') && stray.includes('NRK-0000009/stray') && stray.includes('verify-old'), stray);
    assert.ok(goneLine?.includes('1件') && goneLine.includes('NRK-0000001/gone'), goneLine);
    assert.ok(!stray?.includes('known'));
  });
});

function parseSyntax(argv: string[]): 'syntax' | 'ok' {
  try {
    parseMainCliArgs(argv);
    return 'ok';
  } catch (err) {
    if (err instanceof CliSyntaxError) return 'syntax';
    throw err;
  }
}
