import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Commit, HubConfig, IsoTime, WorkNo } from '../contracts/common.ts';
import { type AuthorKind, postKindsByRole, type Role } from '../contracts/domain.ts';
import type { CurrentTarget, Envelope, ExternalItem } from '../contracts/envelope.ts';
import { RelPath } from '../contracts/launcher.ts';
import {
  AssigneeRow,
  CloneRow,
  DeliveryRow,
  LaunchRow,
  PostRow,
  ProjectRow,
  RefsJson,
  RosterRow,
  RosterSlotRow,
  TicketRow,
  ToJson,
} from '../contracts/ledger-schema.ts';
import type {
  ClaimContractHubOutput,
  ClaimContractInput,
  DecideReturnHubOutput,
  DecideReturnInput,
  DeclareMergeableHubOutput,
  DeclareMergeableInput,
  GetBoardAssigneeInput,
  GetBoardHubOutput,
  GetBoardOrchestratorInput,
  PostContractHubOutput,
  PostContractInput,
  PostMessageHubOutput,
  PostMessageInput,
  ProposeRosterHubOutput,
  ProposeRosterInput,
  ReadDeliverableHubOutput,
  ReadDeliverableInput,
  RegisterHubOutput,
  RegisterInput,
  SubmitApprovalRequestHubOutput,
  SubmitApprovalRequestInput,
  SubmitDeliverableHubOutput,
  SubmitDeliverableInput,
  SubmitVerdictHubOutput,
  SubmitVerdictInput,
  WaitForEventHubOutput,
  WaitForEventInput,
} from '../contracts/mcp-tools.ts';
import {
  type BriefPayload,
  READ_DELIVERABLE_MAX_READ_BYTES,
  READ_DELIVERABLE_MAX_RETURN_BYTES,
  READ_DELIVERABLE_NOTICE,
  WAIT_FOR_EVENT_MAX_EVENTS,
} from '../contracts/mcp-tools.ts';
import type { HubGitPort, LauncherPort } from '../contracts/ports.ts';
import type { RejectCategory } from '../contracts/rejection.ts';
import {
  type AuthenticatedCaller,
  evaluateLaunchValidity,
  type LaunchCaller,
  type ShouldSuspendDeadlineFn,
} from './auth.ts';
import { projectBoardThreadOrQueue, projectBoardTickets } from './board.ts';
import { attachBriefToEnvelope, briefDetail } from './brief.ts';
import { appendApprovalRecord, ChainCorruptionError, computeIdempotencyDigest } from './chain.ts';
import type { HubEvents } from './events.ts';
import {
  enqueueLaunchReservation,
  getDeliveryFollowupState,
  hasLegacyBranchUpdateFailure,
  hasValidCheckRunForDelivery,
  recordDeliveryFollowupWaiting,
} from './followups.ts';
import type { JobCoordinator } from './jobs.ts';
import {
  beginIdempotency,
  finishIdempotency,
  formatWorkNo,
  recordOperationLog,
  verifyWorkNo,
  withImmediateTransaction,
} from './ledger.ts';
import {
  evaluateIndependence,
  findModelEntry,
  getLatestRosterWithSlots,
  isRosterApprovalValid,
  reevaluateRosterIndependence,
} from './roster.ts';
import { applyTransition, insertPost } from './state-machine.ts';
import { planWake, unansweredQuestions } from './wake.ts';

export interface OperationContext {
  db: DatabaseSync;
  config: HubConfig;
  now: () => IsoTime;
  git: HubGitPort;
  launcher: LauncherPort;
  jobs: JobCoordinator;
  events: HubEvents;
  isAccepting: () => boolean;
  isAcceptingLaunch?: (launchId: number) => boolean;
  isAcceptingRead?: () => boolean;
  shouldSuspendDeadline?: ShouldSuspendDeadlineFn;
  onChainCorruption: (err: ChainCorruptionError) => void;
  // MCP のツール処理本体を、応答のストリームと別に最後まで追跡する（計画停止の閉鎖が完了を待つ）
  trackToolCall?: <T>(p: Promise<T>) => Promise<T>;
}

// 回答のためだけの起動の識別子か（2.5.4。使える道具は get_board と種類 answer の post_message だけ）
export function isAnswerOnlyLaunch(caller: AuthenticatedCaller): boolean {
  return caller.kind === 'launch' && caller.launch.purpose === 'answer';
}

export function answerOnlyRejection<T>(toolName: string): Envelope<T> {
  return makeRejectedEnvelope(
    'forbidden',
    'answer_only_launch',
    `回答のためだけの起動では ${toolName} を呼び出せません（get_board と、種類 answer の post_message だけ使えます）`,
  );
}

export function makeRejectedEnvelope<T>(
  category: RejectCategory,
  condition: string,
  message: string,
  extra?: {
    current_state?: TicketRow['state'];
    current_target?: CurrentTarget;
    revoke_reason?: string;
  },
): Envelope<T> {
  return {
    outcome: 'rejected',
    rejection: {
      category,
      condition,
      message,
      ...(extra?.current_state !== undefined ? { current_state: extra.current_state } : {}),
      ...(extra?.current_target !== undefined ? { current_target: extra.current_target } : {}),
      ...(extra?.revoke_reason !== undefined ? { revoke_reason: extra.revoke_reason } : {}),
    },
    external: [],
  };
}

function makeAcceptedEnvelope<T>(hub: T, external: ExternalItem[] = []): Envelope<T> {
  return { outcome: 'accepted', hub, external };
}

function makeUnchangedEnvelope<T>(hub: T, external: ExternalItem[] = []): Envelope<T> {
  return { outcome: 'unchanged', hub, external };
}

function makeInProgressEnvelope<T>(): Envelope<T> {
  return { outcome: 'in_progress', external: [] };
}

// 非同期操作の事前トランザクションで早期終了した結果を DT-22 へ記録して返却する
function resolveAsyncPreResult<T>(
  ctx: OperationContext,
  caller: AuthenticatedCaller,
  operation: string,
  targetForLog: string | null,
  pre:
    | { kind: 'conflict' }
    | { kind: 'in_progress' }
    | { kind: 'cached'; responseJson: string }
    | { kind: 'done'; env: Envelope<T> },
): Envelope<T> {
  if (pre.kind === 'done') {
    return pre.env;
  }
  const now = ctx.now();
  if (pre.kind === 'conflict') {
    const env = makeRejectedEnvelope<T>(
      'idempotency_conflict',
      'idempotency_conflict',
      '同じ冪等キーで異なる操作または内容が送信されました',
    );
    withImmediateTransaction(ctx.db, () => {
      recordOperationLog(ctx.db, {
        at: now,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation,
        target: targetForLog,
        result: 'rejected',
        rejectCategory: 'idempotency_conflict',
        detail: { condition: 'idempotency_conflict' },
      });
    });
    return env;
  }
  if (pre.kind === 'in_progress') {
    withImmediateTransaction(ctx.db, () => {
      recordOperationLog(ctx.db, {
        at: now,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation,
        target: targetForLog,
        result: 'in_progress',
        rejectCategory: null,
        detail: null,
      });
    });
    return makeInProgressEnvelope<T>();
  }
  const parsed = JSON.parse(pre.responseJson) as Envelope<T>;
  withImmediateTransaction(ctx.db, () => {
    recordOperationLog(ctx.db, {
      at: now,
      callerKind: caller.callerKind,
      callerRef: caller.callerRef,
      operation,
      target: targetForLog,
      result: parsed.outcome === 'rejected' ? 'rejected' : parsed.outcome,
      rejectCategory: parsed.outcome === 'rejected' ? parsed.rejection.category : null,
      detail: { cached: true },
    });
  });
  return parsed;
}

// 非同期操作の外部処理・確定トランザクションの例外時に DT-20 を retryable へ確定し DT-22 を残す
function finishAsyncError<T>(
  ctx: OperationContext,
  caller: AuthenticatedCaller,
  operation: string,
  idemKey: string,
  targetForLog: string | null,
  err: unknown,
): Envelope<T> {
  const isChain = err instanceof ChainCorruptionError;
  if (isChain) {
    ctx.onChainCorruption(err);
  }
  const env = isChain
    ? makeRejectedEnvelope<T>('not_accepting', err.condition, err.message)
    : makeRejectedEnvelope<T>(
        'transient',
        'unexpected_error',
        '外部処理または確定処理中に予期しないエラーが発生しました',
      );
  const condition = isChain ? err.condition : 'unexpected_error';
  const category: RejectCategory = isChain ? 'not_accepting' : 'transient';
  const now = ctx.now();
  try {
    withImmediateTransaction(ctx.db, () => {
      finishIdempotency(ctx.db, {
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        idemKey,
        status: 'retryable',
        responseJson: JSON.stringify(env),
        now,
      });
      recordOperationLog(ctx.db, {
        at: now,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation,
        target: targetForLog,
        result: 'rejected',
        rejectCategory: category,
        detail: { condition },
      });
    });
  } catch {
    // 2次失敗時も元エラーの応答を返す
  }
  return env;
}

function recordAsyncPreReject<T>(
  ctx: OperationContext,
  caller: AuthenticatedCaller,
  operation: string,
  idemKey: string,
  targetForLog: string | null,
  now: IsoTime,
  category: RejectCategory,
  condition: string,
  message: string,
  extra?: { current_state?: TicketRow['state']; current_target?: CurrentTarget; revoke_reason?: string },
): { kind: 'done'; env: Envelope<T> } {
  const env = makeRejectedEnvelope<T>(category, condition, message, extra);
  const status = category === 'transient' || category === 'not_accepting' ? 'retryable' : 'rejected';
  finishIdempotency(ctx.db, {
    callerKind: caller.callerKind,
    callerRef: caller.callerRef,
    idemKey,
    status,
    responseJson: JSON.stringify(env),
    now,
  });
  recordOperationLog(ctx.db, {
    at: now,
    callerKind: caller.callerKind,
    callerRef: caller.callerRef,
    operation,
    target: targetForLog,
    result: 'rejected',
    rejectCategory: category,
    detail: { condition },
  });
  return { kind: 'done', env };
}

// accepted / unchanged の応答に依頼票を付け、operation_log の detail に足す印を返す（付ける対象でなければ何もしない）
function withBriefAttached<T>(
  env: Envelope<T>,
  briefContent: (() => string | undefined) | undefined,
): { env: Envelope<T>; detail: Record<string, unknown> | null } {
  if (briefContent === undefined || (env.outcome !== 'accepted' && env.outcome !== 'unchanged')) {
    return { env, detail: null };
  }
  const attached = attachBriefToEnvelope(env as Envelope<{ brief?: BriefPayload | undefined }>, briefContent());
  return { env: attached.env as Envelope<T>, detail: briefDetail(attached.result) };
}

// トランザクション内で冪等キーを確保し、コールバックを実行・保存する（外部処理を伴わない操作用）
function executeIdempotentSync<T>(
  ctx: OperationContext,
  caller: AuthenticatedCaller,
  operation: string,
  idemKey: string,
  rawInputWithoutKey: unknown,
  targetForLog: string | null,
  fn: () => Envelope<T>,
  // 依頼票を付ける（Issue 40）。付けるのは冪等の記録の外側で、記録（response_json）には入れない
  briefContent?: () => string | undefined,
): Envelope<T> {
  const digest = computeIdempotencyDigest(operation, rawInputWithoutKey);
  const now = ctx.now();

  try {
    return withImmediateTransaction(ctx.db, () => {
      const idem = beginIdempotency(ctx.db, {
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        idemKey,
        operation,
        contentDigest: digest,
        now,
      });

      if (idem.kind === 'conflict') {
        recordOperationLog(ctx.db, {
          at: now,
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          operation,
          target: targetForLog,
          result: 'rejected',
          rejectCategory: 'idempotency_conflict',
          detail: { condition: 'idempotency_conflict' },
        });
        return makeRejectedEnvelope<T>(
          'idempotency_conflict',
          'idempotency_conflict',
          '同じ冪等キーで異なる操作または内容が送信されました',
        );
      }

      if (idem.kind === 'in_progress') {
        recordOperationLog(ctx.db, {
          at: now,
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          operation,
          target: targetForLog,
          result: 'in_progress',
          rejectCategory: null,
          detail: null,
        });
        return makeInProgressEnvelope<T>();
      }

      if (idem.kind === 'cached') {
        const parsed = JSON.parse(idem.responseJson) as Envelope<T>;
        const withBrief = withBriefAttached(parsed, briefContent);
        recordOperationLog(ctx.db, {
          at: now,
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          operation,
          target: targetForLog,
          result: parsed.outcome === 'rejected' ? 'rejected' : parsed.outcome,
          rejectCategory: parsed.outcome === 'rejected' ? parsed.rejection.category : null,
          detail: { cached: true, ...withBrief.detail },
        });
        return withBrief.env;
      }

      const env = fn();
      const status =
        env.outcome === 'rejected' &&
        (env.rejection.category === 'transient' || env.rejection.category === 'not_accepting')
          ? 'retryable'
          : env.outcome === 'in_progress'
            ? 'in_progress'
            : env.outcome;

      if (status !== 'in_progress') {
        finishIdempotency(ctx.db, {
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          idemKey,
          status,
          responseJson: JSON.stringify(env),
          now,
        });
      }

      const withBrief = withBriefAttached(env, briefContent);
      recordOperationLog(ctx.db, {
        at: now,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation,
        target: targetForLog,
        result: env.outcome,
        rejectCategory: env.outcome === 'rejected' ? env.rejection.category : null,
        detail: env.outcome === 'rejected' ? { condition: env.rejection.condition } : withBrief.detail,
      });

      return withBrief.env;
    });
  } catch (err) {
    if (err instanceof ChainCorruptionError) {
      ctx.onChainCorruption(err);
      return makeRejectedEnvelope<T>('not_accepting', err.condition, err.message);
    }
    throw err;
  }
}

// 受付状態の判定を主体別に分ける（Issue 50 の 2.5 の 3）
function isHubAcceptingWork(ctx: OperationContext, caller: AuthenticatedCaller): boolean {
  if (caller.kind === 'launch') {
    return ctx.isAcceptingLaunch !== undefined ? ctx.isAcceptingLaunch(caller.launch.id) : ctx.isAccepting();
  }
  return ctx.isAccepting();
}

function isHubAcceptingRead(ctx: OperationContext): boolean {
  return ctx.isAcceptingRead !== undefined ? ctx.isAcceptingRead() : ctx.isAccepting();
}

function checkTicketAcceptable(ctx: OperationContext, caller: AuthenticatedCaller): Envelope<never> | null {
  if (!isHubAcceptingWork(ctx, caller)) {
    return makeRejectedEnvelope('not_accepting', 'hub_not_accepting', 'ハブは現在受付を停止しています');
  }
  return null;
}

// 1. register（PR-105）
export function handleRegister(
  ctx: OperationContext,
  caller: LaunchCaller,
  input: RegisterInput,
): Envelope<RegisterHubOutput> {
  const now = ctx.now();
  return withImmediateTransaction(ctx.db, () => {
    const ticket = TicketRow.parse(ctx.db.prepare('SELECT * FROM tickets WHERE id = ?').get(caller.ticketId));
    if (!isHubAcceptingWork(ctx, caller)) {
      const env = makeRejectedEnvelope<RegisterHubOutput>(
        'not_accepting',
        'hub_not_accepting',
        'ハブは現在受付を停止しています',
      );
      recordOperationLog(ctx.db, {
        at: now,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation: 'register',
        target: ticket.work_no,
        result: 'rejected',
        rejectCategory: 'not_accepting',
        detail: { condition: 'hub_not_accepting' },
      });
      return env;
    }
    const clone = CloneRow.parse(ctx.db.prepare('SELECT * FROM clones WHERE id = ?').get(caller.launch.clone_id));
    const currentAssignee = AssigneeRow.parse(
      ctx.db.prepare('SELECT * FROM assignees WHERE id = ?').get(caller.assignee.id),
    );

    const newTagsJson = JSON.stringify(input.tags ?? []);
    const newAvailable = input.available ? 1 : 0;
    const isSame =
      currentAssignee.display_name === input.display_name &&
      currentAssignee.tags_json === newTagsJson &&
      currentAssignee.available === newAvailable;

    if (!isSame) {
      ctx.db
        .prepare('UPDATE assignees SET display_name = ?, tags_json = ?, available = ? WHERE id = ?')
        .run(input.display_name, newTagsJson, newAvailable, currentAssignee.id);
    }

    const hub: RegisterHubOutput = {
      role: caller.role,
      work_no: ticket.work_no,
      slot_id: caller.slot.id,
      phase: caller.slot.phase,
      is_lead: caller.slot.is_lead === 1,
      vendor: caller.slot.vendor,
      model: caller.slot.model,
      work_branch: ticket.work_branch,
      clone_path: clone.path,
    };

    const env = isSame ? makeUnchangedEnvelope(hub) : makeAcceptedEnvelope(hub);
    recordOperationLog(ctx.db, {
      at: now,
      callerKind: caller.callerKind,
      callerRef: caller.callerRef,
      operation: 'register',
      target: ticket.work_no,
      result: env.outcome,
      rejectCategory: null,
      detail: null,
    });
    return env;
  });
}

// 2. post_contract（PR-201）
export async function handlePostContract(
  ctx: OperationContext,
  caller: AuthenticatedCaller,
  input: PostContractInput,
): Promise<Envelope<PostContractHubOutput>> {
  const { idempotency_key: idemKey, ...rest } = input;
  const digest = computeIdempotencyDigest('post_contract', rest);
  const now = ctx.now();

  const pre = withImmediateTransaction(ctx.db, () => {
    const idem = beginIdempotency(ctx.db, {
      callerKind: caller.callerKind,
      callerRef: caller.callerRef,
      idemKey,
      operation: 'post_contract',
      contentDigest: digest,
      now,
    });
    if (idem.kind !== 'acquired') {
      return idem;
    }

    if (!isHubAcceptingWork(ctx, caller)) {
      return recordAsyncPreReject<PostContractHubOutput>(
        ctx,
        caller,
        'post_contract',
        idemKey,
        null,
        now,
        'not_accepting',
        'hub_not_accepting',
        'ハブは現在受付を停止しています',
      );
    }

    const cfgProject = ctx.config.projects.find((p) => p.name === input.project);
    if (cfgProject === undefined) {
      return recordAsyncPreReject<PostContractHubOutput>(
        ctx,
        caller,
        'post_contract',
        idemKey,
        null,
        now,
        'precondition',
        'project_not_found',
        `設定にプロジェクト「${input.project}」が存在しません`,
      );
    }

    return { kind: 'proceed' as const, cfgProject };
  });

  if (pre.kind !== 'proceed') {
    return resolveAsyncPreResult(ctx, caller, 'post_contract', null, pre);
  }

  const baseBranch = input.base_branch ?? pre.cfgProject.default_base_branch;
  let baseCommit: Commit | null = null;
  try {
    baseCommit = await ctx.git.branchHead({
      repo_path: pre.cfgProject.repo_path,
      branch: baseBranch,
    });
  } catch {
    const env = makeRejectedEnvelope<PostContractHubOutput>(
      'transient',
      'git_branch_head_failed',
      '基底ブランチの先頭コミット取得に失敗しました',
    );
    const logAt = ctx.now();
    withImmediateTransaction(ctx.db, () => {
      finishIdempotency(ctx.db, {
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        idemKey,
        status: 'retryable',
        responseJson: JSON.stringify(env),
        now: logAt,
      });
      recordOperationLog(ctx.db, {
        at: logAt,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation: 'post_contract',
        target: null,
        result: 'rejected',
        rejectCategory: 'transient',
        detail: { condition: 'git_branch_head_failed' },
      });
    });
    return env;
  }

  if (baseCommit === null) {
    const env = makeRejectedEnvelope<PostContractHubOutput>(
      'precondition',
      'base_branch_not_found',
      `基底ブランチ「${baseBranch}」が見つかりません`,
    );
    const logAt = ctx.now();
    withImmediateTransaction(ctx.db, () => {
      finishIdempotency(ctx.db, {
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        idemKey,
        status: 'rejected',
        responseJson: JSON.stringify(env),
        now: logAt,
      });
      recordOperationLog(ctx.db, {
        at: logAt,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation: 'post_contract',
        target: null,
        result: 'rejected',
        rejectCategory: 'precondition',
        detail: { condition: 'base_branch_not_found' },
      });
    });
    return env;
  }

  const commitAt = ctx.now();
  try {
    return withImmediateTransaction(ctx.db, () => {
      if (!isHubAcceptingWork(ctx, caller)) {
        const rej = makeRejectedEnvelope<PostContractHubOutput>(
          'not_accepting',
          'hub_not_accepting',
          'ハブは現在受付を停止しています',
        );
        finishIdempotency(ctx.db, {
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          idemKey,
          status: 'retryable',
          responseJson: JSON.stringify(rej),
          now: commitAt,
        });
        recordOperationLog(ctx.db, {
          at: commitAt,
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          operation: 'post_contract',
          target: null,
          result: 'rejected',
          rejectCategory: 'not_accepting',
          detail: { condition: 'hub_not_accepting' },
        });
        return rej;
      }
      const projectRow = ProjectRow.parse(
        ctx.db.prepare('SELECT * FROM projects WHERE name = ?').get(pre.cfgProject.name),
      );
      const seqRow = ctx.db.prepare('SELECT COALESCE(MAX(work_seq), 0) AS max_seq FROM tickets').get() as {
        max_seq: number;
      };
      const nextWorkSeq = seqRow.max_seq + 1;
      const workNo = formatWorkNo(nextWorkSeq);
      const workBranch = `noraneko/${workNo}`;

      const insertRes = ctx.db
        .prepare(
          `INSERT INTO tickets (
          project_id, work_seq, work_no, requirement, acceptance_json,
          base_branch, work_branch, created_by, state, paused_from_state,
          pause_reasons_json, scope_wait_json, route, approval_scope, return_count,
          approved_design_commit, accepted_commit, merge_check, last_transition_seq,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'orchestrator', 'opened', NULL, '[]', NULL, 'normal', NULL, 0, NULL, NULL, NULL, 0, ?, ?)`,
        )
        .run(
          projectRow.id,
          nextWorkSeq,
          workNo,
          input.requirement,
          JSON.stringify(input.acceptance),
          baseBranch,
          workBranch,
          commitAt,
          commitAt,
        );
      const ticketId = Number(insertRes.lastInsertRowid);

      // thread_seq=1 の発注投稿
      insertPost(ctx.db, {
        ticketId,
        kind: 'order',
        authorKind: 'orchestrator',
        authorRef: 'orchestrator',
        to: ['orchestrator'],
        summary: input.requirement,
        refs: [{ commit: baseCommit }],
        at: commitAt,
      });

      // 遷移 No.1 を記録（tickets.last_transition_seq も更新される）
      applyTransition(ctx.db, {
        ticketId,
        transitionNo: 1,
        operation: 'post_contract',
        actor: 'orchestrator',
        toState: 'opened',
        actorKind: 'orchestrator',
        actorRef: 'orchestrator',
        evidenceKind: null,
        evidenceRef: null,
        at: commitAt,
      });

      const env = makeAcceptedEnvelope<PostContractHubOutput>({
        work_no: workNo,
        state: 'opened',
        work_branch: workBranch,
        base_branch: baseBranch,
        base_commit: baseCommit,
      });

      finishIdempotency(ctx.db, {
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        idemKey,
        status: 'accepted',
        responseJson: JSON.stringify(env),
        now: commitAt,
      });
      recordOperationLog(ctx.db, {
        at: commitAt,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation: 'post_contract',
        target: workNo,
        result: 'accepted',
        rejectCategory: null,
        detail: null,
      });

      return env;
    });
  } catch (err) {
    return finishAsyncError<PostContractHubOutput>(ctx, caller, 'post_contract', idemKey, null, err);
  }
}

// 3. propose_roster（PR-202）
export function handleProposeRoster(
  ctx: OperationContext,
  caller: AuthenticatedCaller,
  input: ProposeRosterInput,
): Envelope<ProposeRosterHubOutput> {
  const { idempotency_key: idemKey, ...rest } = input;
  let scheduledLaunch = false;
  const env = executeIdempotentSync<ProposeRosterHubOutput>(
    ctx,
    caller,
    'propose_roster',
    idemKey,
    rest,
    input.work_no,
    () => {
      if (!verifyWorkNo(input.work_no)) {
        return makeRejectedEnvelope('invalid_input', 'invalid_work_no', '作業番号の検査数字が正しくありません');
      }
      const rawTicket = ctx.db.prepare('SELECT * FROM tickets WHERE work_no = ?').get(input.work_no);
      if (rawTicket === undefined) {
        return makeRejectedEnvelope('precondition', 'ticket_not_found', `チケット ${input.work_no} が見つかりません`);
      }
      const ticket = TicketRow.parse(rawTicket);
      const notAccepting = checkTicketAcceptable(ctx, caller);
      if (notAccepting !== null) return notAccepting;

      if (ticket.state !== 'opened') {
        return makeRejectedEnvelope(
          'state_mismatch',
          'state_not_opened',
          '編成提案は起票（opened）状態でのみ行えます',
          {
            current_state: ticket.state,
          },
        );
      }

      const okRoster = ctx.db
        .prepare('SELECT id FROM rosters WHERE ticket_id = ? AND independence_ok = 1 LIMIT 1')
        .get(ticket.id);
      if (okRoster !== undefined) {
        return makeRejectedEnvelope(
          'state_mismatch',
          'valid_roster_already_exists',
          '既に独立性検査に合格した編成が存在するため再提案できません',
          { current_state: ticket.state },
        );
      }

      const designActivity = ctx.db
        .prepare(
          `SELECT 1 FROM roster_slots rs
         JOIN rosters r ON rs.roster_id = r.id
         WHERE r.ticket_id = ? AND rs.phase = 'design' AND (
           EXISTS (SELECT 1 FROM assignees a WHERE a.slot_id = rs.id) OR
           EXISTS (SELECT 1 FROM launches l WHERE l.slot_id = rs.id) OR
           EXISTS (SELECT 1 FROM clones c WHERE c.slot_id = rs.id)
         ) LIMIT 1`,
        )
        .get(ticket.id);
      if (designActivity !== undefined) {
        return makeRejectedEnvelope(
          'state_mismatch',
          'design_slot_already_used',
          '設計枠の担当・起動・クローンが既に作成されているため再提案できません',
          { current_state: ticket.state },
        );
      }

      // モデル表との完全一致を確認する
      const resolvedSlots: Array<{
        phase: 'design' | 'build' | 'accept';
        cli: 'claude' | 'codex' | 'agy' | 'copilot';
        model: string;
        vendor: 'anthropic' | 'openai' | 'google' | 'github';
        modelVendor: 'anthropic' | 'openai' | 'google';
      }> = [];
      const vendorByPhase: Partial<Record<'design' | 'build' | 'accept', 'anthropic' | 'openai' | 'google'>> = {};

      for (const s of input.slots) {
        const entry = findModelEntry(ctx.config.model_table, s.cli, s.model);
        if (entry === null) {
          return makeRejectedEnvelope(
            'invalid_input',
            'unknown_model',
            `モデル表に (${s.cli}, ${s.model}) が登録されていません`,
          );
        }
        const cliVendor =
          s.cli === 'claude' ? 'anthropic' : s.cli === 'codex' ? 'openai' : s.cli === 'agy' ? 'google' : 'github';
        resolvedSlots.push({
          phase: s.phase,
          cli: s.cli,
          model: s.model,
          vendor: cliVendor,
          modelVendor: entry.model_vendor,
        });
        vendorByPhase[s.phase] = entry.model_vendor;
      }

      if (!vendorByPhase.design || !vendorByPhase.build || !vendorByPhase.accept) {
        return makeRejectedEnvelope('invalid_input', 'missing_phase', '3相の編成が揃っていません');
      }

      const independence = evaluateIndependence(ctx.db, {
        ticketId: ticket.id,
        vendorsByPhase: {
          design: vendorByPhase.design,
          build: vendorByPhase.build,
          accept: vendorByPhase.accept,
        },
      });

      const verRow = ctx.db
        .prepare('SELECT COALESCE(MAX(version), 0) AS max_ver FROM rosters WHERE ticket_id = ?')
        .get(ticket.id) as { max_ver: number };
      const nextVersion = verRow.max_ver + 1;
      const now = ctx.now();

      const rosterRes = ctx.db
        .prepare(
          `INSERT INTO rosters (
          ticket_id, version, proposed_by, independence_ok, independence_detail_json, approved_record_seq, created_at
        ) VALUES (?, ?, 'orchestrator', ?, ?, NULL, ?)`,
        )
        .run(ticket.id, nextVersion, independence.ok ? 1 : 0, JSON.stringify(independence), now);
      const rosterId = Number(rosterRes.lastInsertRowid);

      let designSlotId = 0;
      const insertSlot = ctx.db.prepare(
        `INSERT INTO roster_slots (
        roster_id, phase, is_lead, vendor, cli, model, model_vendor, in_table, same_vendor_exception
      ) VALUES (?, ?, 1, ?, ?, ?, ?, 1, 0)`,
      );
      for (const rs of resolvedSlots) {
        const sRes = insertSlot.run(rosterId, rs.phase, rs.vendor, rs.cli, rs.model, rs.modelVendor);
        if (rs.phase === 'design') {
          designSlotId = Number(sRes.lastInsertRowid);
        }
      }

      if (independence.ok && designSlotId > 0) {
        scheduledLaunch = enqueueLaunchReservation(ctx.db, {
          ticketId: ticket.id,
          slotId: designSlotId,
          phase: 'design',
          rosterVersion: nextVersion,
          expectedMaxGen: 0,
          triggerSeq: ticket.last_transition_seq,
          at: now,
        });
      }

      return makeAcceptedEnvelope<ProposeRosterHubOutput>({
        roster_version: nextVersion,
        independence,
        stamp_required: false,
        design_slot_effective: true,
      });
    },
  );

  if (env.outcome === 'accepted' && scheduledLaunch) {
    ctx.jobs.notifyLaunchScanner();
  }
  return env;
}

// 4. claim_contract（PR-203）
export function handleClaimContract(
  ctx: OperationContext,
  caller: LaunchCaller,
  input: ClaimContractInput,
): Envelope<ClaimContractHubOutput> {
  if (isAnswerOnlyLaunch(caller)) {
    return answerOnlyRejection('claim_contract');
  }
  const { idempotency_key: idemKey, ...rest } = input;
  return executeIdempotentSync(
    ctx,
    caller,
    'claim_contract',
    idemKey,
    rest,
    `launch:${caller.launch.id}`,
    () => {
      const ticket = TicketRow.parse(ctx.db.prepare('SELECT * FROM tickets WHERE id = ?').get(caller.ticketId));
      const notAccepting = checkTicketAcceptable(ctx, caller);
      if (notAccepting !== null) return notAccepting;

      const latestRoster = getLatestRosterWithSlots(ctx.db, ticket.id);
      if (latestRoster === null || latestRoster.roster.id !== caller.roster.id) {
        return makeRejectedEnvelope('precondition', 'roster_not_latest', '最新編成の枠ではありません');
      }
      if (caller.slot.phase !== 'design' && !isRosterApprovalValid(ctx.db, latestRoster.roster)) {
        return makeRejectedEnvelope('precondition', 'roster_not_approved', '編成が監督により承認されていません');
      }

      // 呼んだ起動のために用意した作業クローンの行を引く（Issue 51 の 2.3 の 4。枠に行が複数あっても決まる）
      const rawClone = ctx.db
        .prepare('SELECT * FROM clones WHERE id = ? AND discarded_at IS NULL')
        .get(caller.launch.clone_id);
      if (rawClone === undefined) {
        return makeRejectedEnvelope('precondition', 'clone_not_ready', '作業クローンが準備されていません');
      }
      const clone = CloneRow.parse(rawClone);

      const assignee = AssigneeRow.parse(
        ctx.db.prepare('SELECT * FROM assignees WHERE id = ?').get(caller.assignee.id),
      );

      // 同じ枠に既に別の有効担当がいるか確認
      const otherClaimed = ctx.db
        .prepare('SELECT id FROM assignees WHERE slot_id = ? AND claimed_at IS NOT NULL AND id != ? LIMIT 1')
        .get(caller.slot.id, assignee.id);
      if (otherClaimed !== undefined) {
        return makeRejectedEnvelope('independence', 'slot_already_claimed', 'この枠は既に他の担当が受注しています');
      }

      // 相ごとの状態確認
      const phase = caller.slot.phase;
      if (phase === 'design') {
        const valid = ticket.state === 'opened' || (ticket.state === 'designing' && assignee.claimed_at !== null);
        if (!valid) {
          return makeRejectedEnvelope('state_mismatch', 'state_not_claimable', '設計を受注できる状態ではありません', {
            current_state: ticket.state,
          });
        }
      } else if (phase === 'build') {
        if (ticket.state !== 'building') {
          return makeRejectedEnvelope('state_mismatch', 'state_not_building', '製造を受注できる状態ではありません', {
            current_state: ticket.state,
          });
        }
      } else if (phase === 'accept') {
        if (ticket.state !== 'accepting') {
          return makeRejectedEnvelope('state_mismatch', 'state_not_accepting', '検収を受注できる状態ではありません', {
            current_state: ticket.state,
          });
        }
      }

      if (assignee.claimed_at !== null) {
        return makeUnchangedEnvelope<ClaimContractHubOutput>({
          clone_path: clone.path,
          work_branch: ticket.work_branch,
          base_branch: ticket.base_branch,
          state: ticket.state,
          transition_no: null,
        });
      }

      const now = ctx.now();
      ctx.db
        .prepare('UPDATE assignees SET claimed_at = ?, claimed_launch_id = ? WHERE id = ?')
        .run(now, caller.launch.id, assignee.id);

      const transitionNo = phase === 'design' && ticket.state === 'opened' ? 2 : 29;
      const toState = transitionNo === 2 ? 'designing' : ticket.state;

      applyTransition(ctx.db, {
        ticketId: ticket.id,
        transitionNo,
        operation: 'claim_contract',
        actor: 'slot_assignee',
        toState,
        actorKind: 'assignee',
        actorRef: String(assignee.id),
        evidenceKind: null,
        evidenceRef: null,
        at: now,
      });

      return makeAcceptedEnvelope<ClaimContractHubOutput>({
        clone_path: clone.path,
        work_branch: ticket.work_branch,
        base_branch: ticket.base_branch,
        state: toState,
        transition_no: transitionNo,
      });
    },
    () => ctx.jobs.getBrief(caller.launch.id),
  );
}

// 5. submit_deliverable（PR-204）
export async function handleSubmitDeliverable(
  ctx: OperationContext,
  caller: LaunchCaller,
  input: SubmitDeliverableInput,
): Promise<Envelope<SubmitDeliverableHubOutput>> {
  if (isAnswerOnlyLaunch(caller)) {
    return answerOnlyRejection('submit_deliverable');
  }
  const { idempotency_key: idemKey, ...rest } = input;
  const digest = computeIdempotencyDigest('submit_deliverable', rest);
  const now = ctx.now();

  const pre = withImmediateTransaction(ctx.db, () => {
    const idem = beginIdempotency(ctx.db, {
      callerKind: caller.callerKind,
      callerRef: caller.callerRef,
      idemKey,
      operation: 'submit_deliverable',
      contentDigest: digest,
      now,
    });
    if (idem.kind !== 'acquired') {
      return idem;
    }

    const finishReject = (
      category: RejectCategory,
      condition: string,
      message: string,
      extra?: { current_state?: TicketRow['state']; current_target?: CurrentTarget },
    ) =>
      recordAsyncPreReject<SubmitDeliverableHubOutput>(
        ctx,
        caller,
        'submit_deliverable',
        idemKey,
        null,
        now,
        category,
        condition,
        message,
        extra,
      );

    const ticket = TicketRow.parse(ctx.db.prepare('SELECT * FROM tickets WHERE id = ?').get(caller.ticketId));
    const notAccepting = checkTicketAcceptable(ctx, caller);
    if (notAccepting !== null) {
      finishIdempotency(ctx.db, {
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        idemKey,
        status: 'retryable',
        responseJson: JSON.stringify(notAccepting),
        now,
      });
      recordOperationLog(ctx.db, {
        at: now,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation: 'submit_deliverable',
        target: ticket.work_no,
        result: 'rejected',
        rejectCategory: 'not_accepting',
        detail: { condition: notAccepting.outcome === 'rejected' ? notAccepting.rejection.condition : 'not_accepting' },
      });
      return { kind: 'done' as const, env: notAccepting };
    }

    if (input.report.summary.trim().length === 0) {
      return finishReject('invalid_input', 'empty_summary', '納品報告の要約が空です');
    }

    const phase = caller.slot.phase;
    if (phase === 'design' && input.design === undefined) {
      return finishReject('invalid_input', 'missing_design_meta', '設計納品には design 項目が必要です');
    }
    if (phase === 'build' && input.design !== undefined) {
      return finishReject('invalid_input', 'unexpected_design_meta', '製造納品に design 項目は指定できません');
    }
    if (input.design !== undefined) {
      if (!RelPath.safeParse(input.design.doc_path).success) {
        return finishReject('invalid_input', 'invalid_doc_path', '設計書の相対パスが不正です');
      }
      if (input.design.questions_path !== undefined && !RelPath.safeParse(input.design.questions_path).success) {
        return finishReject('invalid_input', 'invalid_questions_path', '要確認事項の相対パスが不正です');
      }
    }

    const assignee = AssigneeRow.parse(ctx.db.prepare('SELECT * FROM assignees WHERE id = ?').get(caller.assignee.id));
    if (assignee.claimed_at === null) {
      return finishReject('precondition', 'contract_not_claimed', '受注完了前に納品はできません');
    }

    const expectedState = phase === 'design' ? 'designing' : 'building';
    if (ticket.state !== expectedState) {
      return finishReject(
        'state_mismatch',
        'invalid_state_for_delivery',
        `現在の状態（${ticket.state}）では納品できません`,
        { current_state: ticket.state },
      );
    }

    if (phase === 'build') {
      if (ticket.approved_design_commit === null || ticket.approval_scope !== 'until_merge_declaration') {
        return finishReject('precondition', 'design_approval_missing', '有効な設計承認がありません');
      }
    }

    if (!ctx.jobs.tryAcquireTicketLock(ticket.id)) {
      return finishReject('transient', 'ticket_locked', '対象チケットの別処理が進行中です');
    }

    const clone = CloneRow.parse(ctx.db.prepare('SELECT * FROM clones WHERE id = ?').get(caller.launch.clone_id));
    const project = ProjectRow.parse(ctx.db.prepare('SELECT * FROM projects WHERE id = ?').get(ticket.project_id));

    return {
      kind: 'proceed' as const,
      ticket,
      assignee,
      clone,
      project,
    };
  });

  if (pre.kind !== 'proceed') {
    return resolveAsyncPreResult(ctx, caller, 'submit_deliverable', null, pre);
  }

  const { ticket, assignee, clone, project } = pre;
  const phase = caller.slot.phase as 'design' | 'build';
  const finishExternalReject = (
    category: RejectCategory,
    condition: string,
    message: string,
    extra?: { current_target?: CurrentTarget },
  ): Envelope<SubmitDeliverableHubOutput> => {
    const env = makeRejectedEnvelope<SubmitDeliverableHubOutput>(category, condition, message, extra);
    const t = ctx.now();
    withImmediateTransaction(ctx.db, () => {
      finishIdempotency(ctx.db, {
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        idemKey,
        status: category === 'transient' ? 'retryable' : 'rejected',
        responseJson: JSON.stringify(env),
        now: t,
      });
      recordOperationLog(ctx.db, {
        at: t,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation: 'submit_deliverable',
        target: ticket.work_no,
        result: 'rejected',
        rejectCategory: category,
        detail: { condition },
      });
    });
    return env;
  };

  try {
    // 1. cloneStatus 確認
    const statusRes = await ctx.launcher.cloneStatus({ clone_path: clone.path });
    if (!statusRes.ok) {
      return finishExternalReject(
        'transient',
        `clone_status_${statusRes.error.code}`,
        'クローンの状態確認に失敗しました',
      );
    }
    if (statusRes.result.branch !== ticket.work_branch) {
      return finishExternalReject(
        'target_mismatch',
        'work_branch_mismatch',
        `クローンのブランチ（${statusRes.result.branch}）が作業ブランチ（${ticket.work_branch}）と一致しません`,
      );
    }
    if (statusRes.result.dirty_tracked) {
      return finishExternalReject(
        'target_mismatch',
        'dirty_tracked_changes',
        '追跡中の未コミット変更が残っているため納品できません',
      );
    }

    // 2. base_delivery_commit の決定と makeDeliveryCommit
    let baseDeliveryCommit: Commit | null = caller.launch.start_commit;
    if (phase === 'design') {
      const latestBuild = ctx.db
        .prepare(
          "SELECT delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'build' ORDER BY id DESC LIMIT 1",
        )
        .get(ticket.id) as { delivery_commit: Commit | null } | undefined;
      if (latestBuild?.delivery_commit != null) {
        baseDeliveryCommit = latestBuild.delivery_commit;
      }
    }

    const delivCountRow = ctx.db
      .prepare("SELECT COUNT(*) AS cnt FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = ?")
      .get(ticket.id, phase) as { cnt: number };
    const delivRound = delivCountRow.cnt + 1;

    const makeRes = await ctx.launcher.makeDeliveryCommit({
      clone_path: clone.path,
      work_branch: ticket.work_branch,
      declared_commit: input.target_commit,
      message: `${phase === 'design' ? '設計' : '製造'}納品 #${delivRound}\n\nNoraneko-Ticket: ${ticket.work_no}`,
      author: {
        name: assignee.git_author_name,
        email: assignee.git_author_email,
      },
      base_delivery_commit: baseDeliveryCommit,
    });
    if (!makeRes.ok) {
      const cat: RejectCategory =
        makeRes.error.code === 'precondition' || makeRes.error.code === 'invalid_input'
          ? 'target_mismatch'
          : 'transient';
      return finishExternalReject(cat, `make_delivery_${makeRes.error.code}`, '納品コミットの作成に失敗しました');
    }

    const deliveryCommit = makeRes.result.delivery_commit;
    if (statusRes.result.head !== input.target_commit && !makeRes.result.already_existed) {
      return finishExternalReject(
        'target_mismatch',
        'declared_commit_mismatch',
        '申告されたコミットがクローンの先頭と一致しません',
      );
    }

    // 3. deliveryId 予約と fetchDelivery
    const deliveryId = ctx.jobs.reserveDeliveryId(caller.callerKind, caller.callerRef, idemKey);
    const fetchRes = await ctx.git.fetchDelivery({
      repo_path: project.repo_path,
      clone_path: clone.path,
      commit: deliveryCommit,
      work_no: ticket.work_no,
      delivery_id: deliveryId,
    });
    if (!fetchRes.ok) {
      return finishExternalReject(
        'transient',
        `fetch_delivery_${fetchRes.reason}`,
        '納品コミットの取込みに失敗しました',
      );
    }

    // D-3: ハッシュ、親1つとその値、末尾行を確認
    const expectedTrailer = `Noraneko-Ticket: ${ticket.work_no}`;
    if (
      fetchRes.fetched_commit !== deliveryCommit ||
      fetchRes.parents.length !== 1 ||
      fetchRes.parents[0] !== input.target_commit ||
      fetchRes.ticket_trailer !== expectedTrailer
    ) {
      return finishExternalReject(
        'target_mismatch',
        'delivery_commit_verification_failed',
        '取り込んだ納品コミットの親または末尾行の検証に失敗しました',
      );
    }

    // 4. 設計書・要確認事項の存在確認
    if (phase === 'design' && input.design !== undefined) {
      const docContent = await ctx.git.readFileAt({
        repo_path: project.repo_path,
        commit: deliveryCommit,
        path: input.design.doc_path,
      });
      if (docContent === null) {
        return finishExternalReject(
          'precondition',
          'design_doc_not_found',
          `設計書 ${input.design.doc_path} が見つかりません`,
        );
      }
      if (input.design.questions_path !== undefined) {
        const qContent = await ctx.git.readFileAt({
          repo_path: project.repo_path,
          commit: deliveryCommit,
          path: input.design.questions_path,
        });
        if (qContent === null) {
          return finishExternalReject(
            'precondition',
            'questions_doc_not_found',
            `要確認事項 ${input.design.questions_path} が見つかりません`,
          );
        }
      }
    }

    // 5. 直前に受理した設計・製造の納品コミットを取得（expected_old 用）
    const prevDeliveryRow = ctx.db
      .prepare(
        "SELECT delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' ORDER BY id DESC LIMIT 1",
      )
      .get(ticket.id) as { delivery_commit: Commit | null } | undefined;
    const expectedOld = prevDeliveryRow?.delivery_commit ?? null;

    // 6. トランザクション確定
    const commitAt = ctx.now();
    const env = withImmediateTransaction(ctx.db, () => {
      const finishTxReject = (
        category: RejectCategory,
        condition: string,
        message: string,
        extra?: { current_state?: TicketRow['state']; current_target?: CurrentTarget; revoke_reason?: string },
      ): Envelope<SubmitDeliverableHubOutput> => {
        const rej = makeRejectedEnvelope<SubmitDeliverableHubOutput>(category, condition, message, extra);
        const status = category === 'transient' || category === 'not_accepting' ? 'retryable' : 'rejected';
        finishIdempotency(ctx.db, {
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          idemKey,
          status,
          responseJson: JSON.stringify(rej),
          now: commitAt,
        });
        recordOperationLog(ctx.db, {
          at: commitAt,
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          operation: 'submit_deliverable',
          target: ticket.work_no,
          result: 'rejected',
          rejectCategory: category,
          detail: { condition },
        });
        return rej;
      };

      const currentTicket = TicketRow.parse(ctx.db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id));
      const txNotAccepting = checkTicketAcceptable(ctx, caller);
      if (txNotAccepting !== null) {
        finishIdempotency(ctx.db, {
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          idemKey,
          status: 'retryable',
          responseJson: JSON.stringify(txNotAccepting),
          now: commitAt,
        });
        recordOperationLog(ctx.db, {
          at: commitAt,
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          operation: 'submit_deliverable',
          target: currentTicket.work_no,
          result: 'rejected',
          rejectCategory: 'not_accepting',
          detail: {
            condition: txNotAccepting.outcome === 'rejected' ? txNotAccepting.rejection.condition : 'not_accepting',
          },
        });
        return txNotAccepting;
      }

      const currentLaunch = LaunchRow.parse(
        ctx.db.prepare('SELECT * FROM launches WHERE id = ?').get(caller.launch.id),
      );
      const currentAssignee = AssigneeRow.parse(
        ctx.db.prepare('SELECT * FROM assignees WHERE id = ?').get(caller.assignee.id),
      );
      const currentSlot = RosterSlotRow.parse(
        ctx.db.prepare('SELECT * FROM roster_slots WHERE id = ?').get(caller.slot.id),
      );
      const currentRoster = RosterRow.parse(ctx.db.prepare('SELECT * FROM rosters WHERE id = ?').get(caller.roster.id));
      const validity = evaluateLaunchValidity(
        ctx.db,
        currentLaunch,
        currentAssignee,
        currentSlot,
        currentRoster,
        commitAt,
        ctx.shouldSuspendDeadline,
      );
      if (!validity.valid) {
        return finishTxReject('revoked', 'launch_revoked', '起動識別子は失効しています', {
          ...(validity.reason !== null ? { revoke_reason: validity.reason } : {}),
        });
      }
      if (currentAssignee.claimed_at === null) {
        return finishTxReject('precondition', 'contract_not_claimed', '受注完了前に納品はできません');
      }
      if (currentTicket.state !== (phase === 'design' ? 'designing' : 'building')) {
        return finishTxReject(
          'state_mismatch',
          'state_changed_during_delivery',
          '納品処理中にチケット状態が変化しました',
          { current_state: currentTicket.state },
        );
      }
      if (phase === 'build') {
        if (
          currentTicket.approved_design_commit === null ||
          currentTicket.approval_scope !== 'until_merge_declaration'
        ) {
          return finishTxReject('precondition', 'design_approval_missing', '有効な設計承認がありません');
        }
      }

      ctx.db
        .prepare(
          `INSERT INTO deliveries (
            id, ticket_id, assignee_id, launch_id, kind, phase,
            declared_commit, delivery_commit, report_json,
            verdict, findings_json, proposed_return, decided_return, decided_at, approval_record_seq, at
          ) VALUES (?, ?, ?, ?, 'deliverable', ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?)`,
        )
        .run(
          deliveryId,
          ticket.id,
          assignee.id,
          caller.launch.id,
          phase,
          input.target_commit,
          deliveryCommit,
          JSON.stringify(input.report),
          commitAt,
        );

      // 起動識別子を失効させる
      ctx.db
        .prepare(
          `UPDATE launches
           SET revoked_at = COALESCE(revoked_at, ?),
               revoke_reason = COALESCE(revoke_reason, 'delivered')
           WHERE id = ?`,
        )
        .run(commitAt, caller.launch.id);

      const postRefs =
        phase === 'design' && input.design !== undefined
          ? [
              { path: input.design.doc_path, commit: deliveryCommit },
              ...(input.design.questions_path !== undefined ? [{ path: input.design.questions_path }] : []),
            ]
          : [{ commit: deliveryCommit }];

      insertPost(ctx.db, {
        ticketId: ticket.id,
        kind: 'delivery',
        authorKind: 'hub',
        authorRef: `delivery:${deliveryId}`,
        to: ['orchestrator'],
        summary: input.report.summary,
        refs: postRefs,
        at: commitAt,
      });

      let resultState: TicketRow['state'] = currentTicket.state;
      let transitionNo: 8 | null = null;
      let followupTriggerSeq = currentTicket.last_transition_seq;
      if (phase === 'build') {
        const tr8 = applyTransition(ctx.db, {
          ticketId: ticket.id,
          transitionNo: 8,
          operation: 'submit_deliverable',
          actor: 'build_lead',
          toState: 'accepting',
          actorKind: 'assignee',
          actorRef: String(assignee.id),
          evidenceKind: 'delivery',
          evidenceRef: String(deliveryId),
          at: commitAt,
        });
        followupTriggerSeq = tr8.seq;
        resultState = 'accepting';
        transitionNo = 8;
      }

      // 2.7 納品後処理の開始を同じ確定で操作記録へ残す
      recordDeliveryFollowupWaiting(ctx.db, {
        deliveryId,
        ticketId: ticket.id,
        phase,
        workBranch: ticket.work_branch,
        deliveryCommit,
        expectedOld,
        triggerSeq: followupTriggerSeq,
        at: commitAt,
      });

      const okEnv = makeAcceptedEnvelope<SubmitDeliverableHubOutput>({
        delivery_commit: deliveryCommit,
        result: phase === 'build' ? 'advanced' : 'unchanged_state',
        state: resultState,
        transition_no: transitionNo,
        token_revoked: true,
      });

      finishIdempotency(ctx.db, {
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        idemKey,
        status: 'accepted',
        responseJson: JSON.stringify(okEnv),
        now: commitAt,
      });
      recordOperationLog(ctx.db, {
        at: commitAt,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation: 'submit_deliverable',
        target: ticket.work_no,
        result: 'accepted',
        rejectCategory: null,
        detail: { delivery_id: deliveryId, phase },
      });

      return okEnv;
    });

    if (env.outcome === 'accepted') {
      ctx.jobs.releaseDeliveryIdReservation(caller.callerKind, caller.callerRef, idemKey);
      ctx.jobs.scheduleKillLaunch(caller.launch.id, 'delivered');
      ctx.jobs.notifyDeliveryFollowupScanner();
    }

    return env;
  } catch (err) {
    return finishAsyncError<SubmitDeliverableHubOutput>(
      ctx,
      caller,
      'submit_deliverable',
      idemKey,
      ticket.work_no,
      err,
    );
  } finally {
    ctx.jobs.releaseTicketLock(ticket.id);
  }
}

// 6. submit_verdict（PR-209）
export async function handleSubmitVerdict(
  ctx: OperationContext,
  caller: LaunchCaller,
  input: SubmitVerdictInput,
): Promise<Envelope<SubmitVerdictHubOutput>> {
  if (isAnswerOnlyLaunch(caller)) {
    return answerOnlyRejection('submit_verdict');
  }
  const { idempotency_key: idemKey, ...rest } = input;
  const digest = computeIdempotencyDigest('submit_verdict', rest);
  const now = ctx.now();

  const pre = withImmediateTransaction(ctx.db, () => {
    const idem = beginIdempotency(ctx.db, {
      callerKind: caller.callerKind,
      callerRef: caller.callerRef,
      idemKey,
      operation: 'submit_verdict',
      contentDigest: digest,
      now,
    });
    if (idem.kind !== 'acquired') {
      return idem;
    }

    const finishReject = (
      category: RejectCategory,
      condition: string,
      message: string,
      extra?: { current_state?: TicketRow['state']; current_target?: CurrentTarget },
    ) =>
      recordAsyncPreReject<SubmitVerdictHubOutput>(
        ctx,
        caller,
        'submit_verdict',
        idemKey,
        null,
        now,
        category,
        condition,
        message,
        extra,
      );

    const ticket = TicketRow.parse(ctx.db.prepare('SELECT * FROM tickets WHERE id = ?').get(caller.ticketId));
    const notAccepting = checkTicketAcceptable(ctx, caller);
    if (notAccepting !== null) {
      finishIdempotency(ctx.db, {
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        idemKey,
        status: 'retryable',
        responseJson: JSON.stringify(notAccepting),
        now,
      });
      recordOperationLog(ctx.db, {
        at: now,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation: 'submit_verdict',
        target: ticket.work_no,
        result: 'rejected',
        rejectCategory: 'not_accepting',
        detail: { condition: notAccepting.outcome === 'rejected' ? notAccepting.rejection.condition : 'not_accepting' },
      });
      return { kind: 'done' as const, env: notAccepting };
    }

    const assignee = AssigneeRow.parse(ctx.db.prepare('SELECT * FROM assignees WHERE id = ?').get(caller.assignee.id));
    if (assignee.claimed_at === null) {
      return finishReject('precondition', 'contract_not_claimed', '受注完了前に判定はできません');
    }

    if (ticket.state !== 'accepting') {
      return finishReject(
        'state_mismatch',
        'state_not_accepting',
        `現在の状態（${ticket.state}）では検収判定できません`,
        { current_state: ticket.state },
      );
    }

    const latestRoster = getLatestRosterWithSlots(ctx.db, ticket.id);
    if (latestRoster === null) {
      return finishReject('precondition', 'roster_missing', '編成表が見つかりません');
    }
    const ind = reevaluateRosterIndependence(ctx.db, ticket.id, latestRoster.roster.id, latestRoster.slots);
    if (!ind.ok) {
      return finishReject('independence', 'independence_violation', '検収枠の独立性要件を満たしていません');
    }

    const latestBuildRaw = ctx.db
      .prepare(
        "SELECT * FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'build' ORDER BY id DESC LIMIT 1",
      )
      .get(ticket.id);
    if (latestBuildRaw === undefined) {
      return finishReject('precondition', 'build_delivery_missing', '対象の製造納品が見つかりません');
    }
    const latestBuild = DeliveryRow.parse(latestBuildRaw);
    const targetCommit = latestBuild.delivery_commit;
    if (targetCommit === null) {
      return finishReject('precondition', 'build_commit_missing', '製造納品コミットが記録されていません');
    }

    // 同一製造納品版への再判定を拒否
    const existingVerdict = ctx.db
      .prepare("SELECT id FROM deliveries WHERE ticket_id = ? AND kind = 'verdict' AND delivery_commit = ? LIMIT 1")
      .get(ticket.id, targetCommit);
    if (existingVerdict !== undefined) {
      return finishReject('precondition', 'already_verdicted', 'この製造納品版に対する判定は既に記録されています');
    }

    // 検査終了確認（2.7 の 8：新版は delivery_id 一致、旧版は delivery_id IS NULL の終了行）
    const buildFollowup = getDeliveryFollowupState(ctx.db, latestBuild.id);
    const isNewBuildDeliv = buildFollowup !== null;
    if (
      ctx.jobs.isBranchUpdatePending(ticket.id) ||
      ctx.jobs.isBranchUpdateFailed(ticket.id) ||
      (buildFollowup !== null &&
        (buildFollowup.latestStatus === 'waiting' || buildFollowup.latestStatus === 'failed')) ||
      !hasValidCheckRunForDelivery(ctx.db, ticket.id, latestBuild.id, targetCommit, isNewBuildDeliv)
    ) {
      return finishReject('precondition', 'checks_not_finished', '対象版の検査が終了していません');
    }

    // 起動時コミット・合格入力との版一致確認
    if (caller.launch.start_commit !== targetCommit) {
      return finishReject(
        'target_mismatch',
        'launch_start_commit_mismatch',
        '検収起動時のコミットが最新製造納品版と一致しません',
        { current_target: { kind: 'commit', field: 'work_branch_head', value: targetCommit } },
      );
    }
    if (input.verdict === 'pass' && input.target_commit !== targetCommit) {
      return finishReject(
        'target_mismatch',
        'verdict_target_commit_mismatch',
        '合格対象のコミットが最新製造納品版と一致しません',
        { current_target: { kind: 'commit', field: 'work_branch_head', value: targetCommit } },
      );
    }

    if (!ctx.jobs.tryAcquireTicketLock(ticket.id)) {
      return finishReject('transient', 'ticket_locked', '対象チケットの別処理が進行中です');
    }

    const project = ProjectRow.parse(ctx.db.prepare('SELECT * FROM projects WHERE id = ?').get(ticket.project_id));
    return { kind: 'proceed' as const, ticket, assignee, project, targetCommit };
  });

  if (pre.kind !== 'proceed') {
    return resolveAsyncPreResult(ctx, caller, 'submit_verdict', null, pre);
  }

  const { ticket, assignee, project, targetCommit } = pre;
  try {
    let workHead: Commit | null = null;
    try {
      workHead = await ctx.git.branchHead({
        repo_path: project.repo_path,
        branch: ticket.work_branch,
      });
    } catch {
      const env = makeRejectedEnvelope<SubmitVerdictHubOutput>(
        'transient',
        'branch_head_failed',
        '作業ブランチの先頭確認に失敗しました',
      );
      const logAt = ctx.now();
      withImmediateTransaction(ctx.db, () => {
        finishIdempotency(ctx.db, {
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          idemKey,
          status: 'retryable',
          responseJson: JSON.stringify(env),
          now: logAt,
        });
        recordOperationLog(ctx.db, {
          at: logAt,
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          operation: 'submit_verdict',
          target: ticket.work_no,
          result: 'rejected',
          rejectCategory: 'transient',
          detail: { condition: 'branch_head_failed' },
        });
      });
      return env;
    }

    if (workHead !== targetCommit) {
      const env = makeRejectedEnvelope<SubmitVerdictHubOutput>(
        'target_mismatch',
        'work_branch_head_mismatch',
        '作業ブランチの先頭が製造納品版と一致しません',
        { current_target: { kind: 'commit', field: 'work_branch_head', value: workHead } },
      );
      const logAt = ctx.now();
      withImmediateTransaction(ctx.db, () => {
        finishIdempotency(ctx.db, {
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          idemKey,
          status: 'rejected',
          responseJson: JSON.stringify(env),
          now: logAt,
        });
        recordOperationLog(ctx.db, {
          at: logAt,
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          operation: 'submit_verdict',
          target: ticket.work_no,
          result: 'rejected',
          rejectCategory: 'target_mismatch',
          detail: { condition: 'work_branch_head_mismatch' },
        });
      });
      return env;
    }

    const deliveryId = ctx.jobs.reserveDeliveryId(caller.callerKind, caller.callerRef, idemKey);
    const commitAt = ctx.now();

    const env = withImmediateTransaction(ctx.db, () => {
      const finishTxReject = (
        category: RejectCategory,
        condition: string,
        message: string,
        extra?: { current_state?: TicketRow['state']; current_target?: CurrentTarget; revoke_reason?: string },
      ): Envelope<SubmitVerdictHubOutput> => {
        const rej = makeRejectedEnvelope<SubmitVerdictHubOutput>(category, condition, message, extra);
        const status = category === 'transient' || category === 'not_accepting' ? 'retryable' : 'rejected';
        finishIdempotency(ctx.db, {
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          idemKey,
          status,
          responseJson: JSON.stringify(rej),
          now: commitAt,
        });
        recordOperationLog(ctx.db, {
          at: commitAt,
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          operation: 'submit_verdict',
          target: ticket.work_no,
          result: 'rejected',
          rejectCategory: category,
          detail: { condition },
        });
        return rej;
      };

      const currentTicket = TicketRow.parse(ctx.db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id));
      const txNotAccepting = checkTicketAcceptable(ctx, caller);
      if (txNotAccepting !== null) {
        finishIdempotency(ctx.db, {
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          idemKey,
          status: 'retryable',
          responseJson: JSON.stringify(txNotAccepting),
          now: commitAt,
        });
        recordOperationLog(ctx.db, {
          at: commitAt,
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          operation: 'submit_verdict',
          target: currentTicket.work_no,
          result: 'rejected',
          rejectCategory: 'not_accepting',
          detail: {
            condition: txNotAccepting.outcome === 'rejected' ? txNotAccepting.rejection.condition : 'not_accepting',
          },
        });
        return txNotAccepting;
      }

      const currentLaunch = LaunchRow.parse(
        ctx.db.prepare('SELECT * FROM launches WHERE id = ?').get(caller.launch.id),
      );
      const currentAssignee = AssigneeRow.parse(
        ctx.db.prepare('SELECT * FROM assignees WHERE id = ?').get(caller.assignee.id),
      );
      const currentSlot = RosterSlotRow.parse(
        ctx.db.prepare('SELECT * FROM roster_slots WHERE id = ?').get(caller.slot.id),
      );
      const currentRoster = RosterRow.parse(ctx.db.prepare('SELECT * FROM rosters WHERE id = ?').get(caller.roster.id));
      const validity = evaluateLaunchValidity(
        ctx.db,
        currentLaunch,
        currentAssignee,
        currentSlot,
        currentRoster,
        commitAt,
        ctx.shouldSuspendDeadline,
      );
      if (!validity.valid) {
        return finishTxReject('revoked', 'launch_revoked', '起動識別子は失効しています', {
          ...(validity.reason !== null ? { revoke_reason: validity.reason } : {}),
        });
      }
      if (currentAssignee.claimed_at === null) {
        return finishTxReject('precondition', 'contract_not_claimed', '受注完了前に判定はできません');
      }
      if (currentTicket.state !== 'accepting') {
        return finishTxReject('state_mismatch', 'state_changed', '判定確定前にチケット状態が変化しました', {
          current_state: currentTicket.state,
        });
      }

      const currentLatestRoster = getLatestRosterWithSlots(ctx.db, currentTicket.id);
      if (currentLatestRoster === null) {
        return finishTxReject('precondition', 'roster_missing', '編成表が見つかりません');
      }
      const currentInd = reevaluateRosterIndependence(
        ctx.db,
        currentTicket.id,
        currentLatestRoster.roster.id,
        currentLatestRoster.slots,
      );
      if (!currentInd.ok) {
        return finishTxReject('independence', 'independence_violation', '検収枠の独立性要件を満たしていません');
      }

      const currentLatestBuildRaw = ctx.db
        .prepare(
          "SELECT * FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'build' ORDER BY id DESC LIMIT 1",
        )
        .get(currentTicket.id);
      const currentLatestBuild =
        currentLatestBuildRaw !== undefined ? DeliveryRow.parse(currentLatestBuildRaw) : undefined;
      if (currentLatestBuild === undefined || currentLatestBuild.delivery_commit !== targetCommit) {
        return finishTxReject('target_mismatch', 'build_delivery_changed', '判定確定前に最新製造納品版が変化しました', {
          current_target: {
            kind: 'commit',
            field: 'work_branch_head',
            value: currentLatestBuild?.delivery_commit ?? null,
          },
        });
      }

      const txExistingVerdict = ctx.db
        .prepare("SELECT id FROM deliveries WHERE ticket_id = ? AND kind = 'verdict' AND delivery_commit = ? LIMIT 1")
        .get(currentTicket.id, targetCommit);
      if (txExistingVerdict !== undefined) {
        return finishTxReject('precondition', 'already_verdicted', 'この製造納品版に対する判定は既に記録されています');
      }

      const txBuildFollowup = getDeliveryFollowupState(ctx.db, currentLatestBuild.id);
      const isTxNewBuildDeliv = txBuildFollowup !== null;
      if (
        ctx.jobs.isBranchUpdatePending(currentTicket.id) ||
        ctx.jobs.isBranchUpdateFailed(currentTicket.id) ||
        (txBuildFollowup !== null &&
          (txBuildFollowup.latestStatus === 'waiting' || txBuildFollowup.latestStatus === 'failed')) ||
        !hasValidCheckRunForDelivery(ctx.db, currentTicket.id, currentLatestBuild.id, targetCommit, isTxNewBuildDeliv)
      ) {
        return finishTxReject('precondition', 'checks_not_finished', '対象版の検査が終了していません');
      }

      let approvalRecordSeq: number | undefined;
      let newReturnCount = currentTicket.return_count;
      let escalated = false;
      let awaitingReturnDecision = false;

      if (input.verdict === 'pass') {
        const rec = appendApprovalRecord(ctx.db, {
          ticketId: currentTicket.id,
          projectId: currentTicket.project_id,
          kind: 'acceptance_pass',
          input: rest,
          shownTarget: { target_commit: targetCommit },
          device: `launch:${caller.launch.id}`,
          at: commitAt,
        });
        approvalRecordSeq = rec.seq;

        ctx.db
          .prepare(
            `INSERT INTO deliveries (
                id, ticket_id, assignee_id, launch_id, kind, phase,
                declared_commit, delivery_commit, report_json,
                verdict, findings_json, proposed_return, decided_return, decided_at, approval_record_seq, at
              ) VALUES (?, ?, ?, ?, 'verdict', 'accept', ?, ?, NULL, 'pass', NULL, NULL, NULL, NULL, ?, ?)`,
          )
          .run(
            deliveryId,
            currentTicket.id,
            assignee.id,
            caller.launch.id,
            targetCommit,
            targetCommit,
            rec.seq,
            commitAt,
          );

        ctx.db
          .prepare('UPDATE tickets SET accepted_commit = ?, updated_at = ? WHERE id = ?')
          .run(targetCommit, commitAt, currentTicket.id);

        insertPost(ctx.db, {
          ticketId: currentTicket.id,
          kind: 'verdict',
          authorKind: 'assignee',
          authorRef: String(assignee.id),
          to: ['orchestrator'],
          summary: input.summary,
          refs: [{ commit: targetCommit }],
          at: commitAt,
        });
      } else {
        newReturnCount = currentTicket.return_count + 1;
        const reachedLimit = newReturnCount >= ctx.config.return_limit;

        ctx.db
          .prepare(
            `INSERT INTO deliveries (
                id, ticket_id, assignee_id, launch_id, kind, phase,
                declared_commit, delivery_commit, report_json,
                verdict, findings_json, proposed_return, decided_return, decided_at, approval_record_seq, at
              ) VALUES (?, ?, ?, ?, 'verdict', 'accept', NULL, ?, NULL, 'fail', ?, ?, NULL, NULL, NULL, ?)`,
          )
          .run(
            deliveryId,
            currentTicket.id,
            assignee.id,
            caller.launch.id,
            targetCommit,
            JSON.stringify(input.findings),
            input.proposed_return,
            commitAt,
          );

        insertPost(ctx.db, {
          ticketId: currentTicket.id,
          kind: 'verdict',
          authorKind: 'assignee',
          authorRef: String(assignee.id),
          to: ['orchestrator'],
          summary: `検収不合格。指摘件数：${input.findings.length}`,
          refs: [{ commit: targetCommit }],
          at: commitAt,
        });

        if (reachedLimit) {
          escalated = true;
          applyTransition(ctx.db, {
            ticketId: currentTicket.id,
            transitionNo: 17,
            operation: 'hub_return_limit',
            actor: 'hub',
            toState: 'escalated',
            fromReturnCountOverride: currentTicket.return_count,
            toReturnCount: newReturnCount,
            actorKind: 'hub',
            actorRef: 'hub',
            evidenceKind: 'verdict',
            evidenceRef: String(deliveryId),
            at: commitAt,
          });
        } else {
          awaitingReturnDecision = true;
          ctx.db
            .prepare('UPDATE tickets SET return_count = ?, updated_at = ? WHERE id = ?')
            .run(newReturnCount, commitAt, currentTicket.id);
        }
      }

      ctx.db
        .prepare(
          `UPDATE launches
             SET revoked_at = COALESCE(revoked_at, ?),
                 revoke_reason = COALESCE(revoke_reason, 'verdict')
             WHERE id = ?`,
        )
        .run(commitAt, caller.launch.id);

      const okEnv = makeAcceptedEnvelope<SubmitVerdictHubOutput>({
        delivery_id: deliveryId,
        return_count: newReturnCount,
        escalated,
        awaiting_return_decision: awaitingReturnDecision,
        ...(approvalRecordSeq !== undefined ? { approval_record_seq: approvalRecordSeq } : {}),
        token_revoked: true,
      });

      finishIdempotency(ctx.db, {
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        idemKey,
        status: 'accepted',
        responseJson: JSON.stringify(okEnv),
        now: commitAt,
      });
      recordOperationLog(ctx.db, {
        at: commitAt,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation: 'submit_verdict',
        target: currentTicket.work_no,
        result: 'accepted',
        rejectCategory: null,
        detail: { delivery_id: deliveryId, verdict: input.verdict },
      });
      return okEnv;
    });

    if (env.outcome === 'accepted') {
      ctx.jobs.releaseDeliveryIdReservation(caller.callerKind, caller.callerRef, idemKey);
      ctx.jobs.scheduleKillLaunch(caller.launch.id, 'verdict');
    }
    return env;
  } catch (err) {
    return finishAsyncError<SubmitVerdictHubOutput>(ctx, caller, 'submit_verdict', idemKey, ticket.work_no, err);
  } finally {
    ctx.jobs.releaseTicketLock(ticket.id);
  }
}

// 7. decide_return（PR-210）
export function handleDecideReturn(
  ctx: OperationContext,
  caller: AuthenticatedCaller,
  input: DecideReturnInput,
): Envelope<DecideReturnHubOutput> {
  const { idempotency_key: idemKey, ...rest } = input;
  let scheduledLaunch = false;
  const env = executeIdempotentSync<DecideReturnHubOutput>(
    ctx,
    caller,
    'decide_return',
    idemKey,
    rest,
    input.work_no,
    () => {
      if (!verifyWorkNo(input.work_no)) {
        return makeRejectedEnvelope('invalid_input', 'invalid_work_no', '作業番号の検査数字が正しくありません');
      }
      const rawTicket = ctx.db.prepare('SELECT * FROM tickets WHERE work_no = ?').get(input.work_no);
      if (rawTicket === undefined) {
        return makeRejectedEnvelope('precondition', 'ticket_not_found', `チケット ${input.work_no} が見つかりません`);
      }
      const ticket = TicketRow.parse(rawTicket);
      const notAccepting = checkTicketAcceptable(ctx, caller);
      if (notAccepting !== null) return notAccepting;

      if (ticket.state !== 'accepting') {
        return makeRejectedEnvelope('state_mismatch', 'state_not_accepting', '戻り先決定は検収中でのみ行えます', {
          current_state: ticket.state,
        });
      }
      if (input.return_to === 'designing' && ticket.route !== 'normal') {
        return makeRejectedEnvelope(
          'state_mismatch',
          'design_return_normal_only',
          '設計への差し戻しは通常ルートのみです',
          {
            current_state: ticket.state,
          },
        );
      }

      const latestBuildRaw = ctx.db
        .prepare(
          "SELECT delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'build' ORDER BY id DESC LIMIT 1",
        )
        .get(ticket.id) as { delivery_commit: Commit | null } | undefined;
      if (latestBuildRaw?.delivery_commit == null) {
        return makeRejectedEnvelope('precondition', 'build_delivery_missing', '最新の製造納品が見つかりません');
      }

      const failVerdictRaw = ctx.db
        .prepare(
          "SELECT * FROM deliveries WHERE ticket_id = ? AND kind = 'verdict' AND verdict = 'fail' AND delivery_commit = ? AND decided_return IS NULL ORDER BY id DESC LIMIT 1",
        )
        .get(ticket.id, latestBuildRaw.delivery_commit);
      if (failVerdictRaw === undefined) {
        return makeRejectedEnvelope('precondition', 'no_pending_fail_verdict', '決定待ちの不合格判定がありません');
      }
      const failVerdict = DeliveryRow.parse(failVerdictRaw);

      if (ticket.return_count >= ctx.config.return_limit) {
        return makeRejectedEnvelope('limit', 'return_limit_reached', '差し戻し上限に達しています');
      }

      const now = ctx.now();
      ctx.db
        .prepare('UPDATE deliveries SET decided_return = ?, decided_at = ? WHERE id = ?')
        .run(input.return_to, now, failVerdict.id);

      const invalidated: Array<'design_approval' | 'acceptance_pass'> = [];

      const accPassRes = ctx.db
        .prepare(
          "UPDATE approval_records SET invalidated_at = ?, invalidated_reason = 'return_decided' WHERE ticket_id = ? AND kind = 'acceptance_pass' AND invalidated_at IS NULL",
        )
        .run(now, ticket.id);
      if (accPassRes.changes > 0) {
        invalidated.push('acceptance_pass');
      }
      ctx.db.prepare('UPDATE tickets SET accepted_commit = NULL WHERE id = ?').run(ticket.id);

      const transitionNo: 11 | 12 = input.return_to === 'building' ? 11 : 12;
      if (transitionNo === 12) {
        const designAppRes = ctx.db
          .prepare(
            "UPDATE approval_records SET invalidated_at = ?, invalidated_reason = 'return_to_design' WHERE ticket_id = ? AND kind = 'design_approval' AND invalidated_at IS NULL",
          )
          .run(now, ticket.id);
        if (designAppRes.changes > 0) {
          invalidated.push('design_approval');
        }
        ctx.db.prepare('UPDATE tickets SET approved_design_commit = NULL WHERE id = ?').run(ticket.id);
      }

      const tr = applyTransition(ctx.db, {
        ticketId: ticket.id,
        transitionNo,
        operation: 'decide_return',
        actor: 'orchestrator',
        toState: input.return_to,
        ...(transitionNo === 12 ? { toScope: null } : {}),
        fromReturnCountOverride: ticket.return_count,
        toReturnCount: ticket.return_count,
        actorKind: 'orchestrator',
        actorRef: 'orchestrator',
        evidenceKind: 'verdict',
        evidenceRef: String(failVerdict.id),
        at: now,
      });

      // 戻り先の起動予約
      const latestRoster = getLatestRosterWithSlots(ctx.db, ticket.id);
      if (latestRoster !== null) {
        const targetPhase = input.return_to === 'building' ? 'build' : 'design';
        const slot = latestRoster.slots.find((s) => s.phase === targetPhase);
        if (slot !== undefined) {
          const maxGenRow = ctx.db
            .prepare('SELECT COALESCE(MAX(generation), 0) AS max_gen FROM launches WHERE slot_id = ?')
            .get(slot.id) as { max_gen: number };
          scheduledLaunch = enqueueLaunchReservation(ctx.db, {
            ticketId: ticket.id,
            slotId: slot.id,
            phase: targetPhase,
            rosterVersion: latestRoster.roster.version,
            expectedMaxGen: maxGenRow.max_gen,
            triggerSeq: tr.seq,
            at: now,
          });
        }
      }

      return makeAcceptedEnvelope<DecideReturnHubOutput>({
        state: input.return_to,
        transition_no: transitionNo,
        invalidated,
      });
    },
  );

  if (env.outcome === 'accepted' && scheduledLaunch) {
    ctx.jobs.notifyLaunchScanner();
  }
  return env;
}

// 8. post_message（PR-301）
export function handlePostMessage(
  ctx: OperationContext,
  caller: AuthenticatedCaller,
  input: PostMessageInput,
): Envelope<PostMessageHubOutput> {
  const { idempotency_key: idemKey, ...rest } = input;
  let wakeIds: number[] = [];
  const env = executeIdempotentSync<PostMessageHubOutput>(
    ctx,
    caller,
    'post_message',
    idemKey,
    rest,
    input.work_no ?? null,
    () => {
      if (caller.kind === 'orchestrator' && input.work_no === undefined) {
        return makeRejectedEnvelope('invalid_input', 'work_no_required', '統括担当からの投稿には作業番号が必要です');
      }
      if (caller.kind === 'launch' && input.work_no !== undefined) {
        return makeRejectedEnvelope('forbidden', 'work_no_forbidden', '担当からの投稿で作業番号は指定できません');
      }
      if (isAnswerOnlyLaunch(caller) && input.kind !== 'answer') {
        return answerOnlyRejection('post_message（種類 answer 以外）');
      }

      const allowedKinds = postKindsByRole[caller.role];
      if (!allowedKinds.includes(input.kind)) {
        return makeRejectedEnvelope(
          'forbidden',
          'post_kind_forbidden',
          `役割 ${caller.role} は投稿種類 ${input.kind} を送信できません`,
        );
      }

      if (input.refs !== undefined) {
        for (const r of input.refs) {
          if (r.path !== undefined && !RelPath.safeParse(r.path).success) {
            return makeRejectedEnvelope('invalid_input', 'invalid_ref_path', '参照パスが安全な相対パスではありません');
          }
        }
      }

      let ticket: TicketRow;
      if (caller.kind === 'orchestrator') {
        const workNo = input.work_no as WorkNo;
        if (!verifyWorkNo(workNo)) {
          return makeRejectedEnvelope('invalid_input', 'invalid_work_no', '作業番号の検査数字が正しくありません');
        }
        const raw = ctx.db.prepare('SELECT * FROM tickets WHERE work_no = ?').get(workNo);
        if (raw === undefined) {
          return makeRejectedEnvelope('precondition', 'ticket_not_found', `チケット ${workNo} が見つかりません`);
        }
        ticket = TicketRow.parse(raw);
      } else {
        ticket = TicketRow.parse(ctx.db.prepare('SELECT * FROM tickets WHERE id = ?').get(caller.ticketId));
      }

      const notAccepting = checkTicketAcceptable(ctx, caller);
      if (notAccepting !== null) return notAccepting;

      const authorKind: AuthorKind = caller.kind === 'orchestrator' ? 'orchestrator' : 'assignee';
      const authorRef = caller.kind === 'orchestrator' ? 'orchestrator' : String(caller.assignee.id);

      // 回答先の質問の決め方（2.3.1）
      const replyTo = resolveReplyTo(ctx.db, ticket, input, authorKind, authorRef);
      if (!replyTo.ok) return replyTo.env;

      const { postId, threadSeq } = insertPost(ctx.db, {
        ticketId: ticket.id,
        kind: input.kind,
        authorKind,
        authorRef,
        to: input.to ?? [],
        summary: input.summary,
        refs: input.refs ?? [],
        at: ctx.now(),
        replyToPostId: replyTo.replyToPostId,
      });

      // 宛先付きの投稿と回答で、在任中の担当を起こす仕事を作る（2.3、2.4）
      wakeIds = planWake(ctx, ticket, {
        postId,
        threadSeq,
        kind: input.kind,
        to: input.to ?? [],
        authorKind: authorKind === 'orchestrator' ? 'orchestrator' : 'assignee',
        authorSlotId: caller.kind === 'launch' ? caller.slot.id : null,
        replyToPostId: replyTo.replyToPostId,
      });

      return makeAcceptedEnvelope<PostMessageHubOutput>({
        post_id: postId,
        thread_seq: threadSeq,
      });
    },
  );
  if (env.outcome === 'accepted' && wakeIds.length > 0) {
    ctx.jobs.notifyLaunchScanner();
  }
  return env;
}

// 回答先の質問を決める（2.3.1）。回答でない投稿に回答先があれば拒否し、回答先がなければ補えるときだけ補う
function resolveReplyTo(
  db: DatabaseSync,
  ticket: TicketRow,
  input: PostMessageInput,
  authorKind: AuthorKind,
  authorRef: string,
): { ok: true; replyToPostId: number | null } | { ok: false; env: Envelope<PostMessageHubOutput> } {
  const reject = (condition: string, message: string) => ({
    ok: false as const,
    env: makeRejectedEnvelope<PostMessageHubOutput>('invalid_input', condition, message),
  });
  if (input.kind !== 'answer') {
    if (input.reply_to_post_id !== undefined) {
      return reject('reply_to_not_allowed', '回答先（reply_to_post_id）は、種類 answer の投稿でだけ指定できます');
    }
    return { ok: true, replyToPostId: null };
  }
  if (input.reply_to_post_id !== undefined) {
    const raw = db.prepare('SELECT * FROM posts WHERE id = ?').get(input.reply_to_post_id);
    if (raw === undefined) {
      return reject('invalid_reply_to', '回答先の投稿が見つかりません');
    }
    const q = PostRow.parse(raw);
    if (q.ticket_id !== ticket.id || q.kind !== 'question') {
      return reject('invalid_reply_to', '回答先は、同じチケットの種類 question の投稿でなければなりません');
    }
    return { ok: true, replyToPostId: q.id };
  }
  const candidates = unansweredQuestions(db, ticket.id).filter(
    (q) => !(q.author_kind === authorKind && q.author_ref === authorRef),
  );
  if (candidates.length === 0) {
    return { ok: true, replyToPostId: null };
  }
  const only = candidates[0];
  if (candidates.length === 1 && only !== undefined) {
    return { ok: true, replyToPostId: only.id };
  }
  return reject('reply_to_required', '回答のない質問が複数あるため、回答先（reply_to_post_id）を指定してください');
}

// 12. wait_for_event（PR-106、PR-C09 の④。Issue 16）
export async function handleWaitForEvent(
  ctx: OperationContext,
  caller: AuthenticatedCaller,
  input: WaitForEventInput,
): Promise<Envelope<WaitForEventHubOutput>> {
  const after = input.after_event_id ?? 0;
  const startedMs = Date.parse(ctx.now());
  ctx.events.markWaitStarted(startedMs);
  ctx.events.flushPending(startedMs);

  const logRejected = (env: Envelope<WaitForEventHubOutput>): Envelope<WaitForEventHubOutput> => {
    if (env.outcome === 'rejected') {
      recordOperationLog(ctx.db, {
        at: ctx.now(),
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation: 'wait_for_event',
        target: input.work_no ?? null,
        result: 'rejected',
        rejectCategory: env.rejection.category,
        detail: { condition: env.rejection.condition },
      });
    }
    return env;
  };

  if (input.work_no !== undefined) {
    if (!verifyWorkNo(input.work_no)) {
      return logRejected(
        makeRejectedEnvelope('invalid_input', 'invalid_work_no', '作業番号の検査数字が正しくありません'),
      );
    }
    if (ctx.db.prepare('SELECT 1 FROM tickets WHERE work_no = ?').get(input.work_no) === undefined) {
      return logRejected(
        makeRejectedEnvelope('precondition', 'ticket_not_found', `チケット ${input.work_no} が見つかりません`),
      );
    }
  }

  const query = (): Array<PostRow & { work_no: WorkNo }> => {
    const sql = `SELECT p.*, t.work_no AS work_no FROM posts p JOIN tickets t ON t.id = p.ticket_id
       WHERE p.id > ? ${input.work_no !== undefined ? 'AND t.work_no = ?' : ''}
       ORDER BY p.id ASC LIMIT ${WAIT_FOR_EVENT_MAX_EVENTS + 1}`;
    const stmt = ctx.db.prepare(sql);
    const raws = input.work_no !== undefined ? stmt.all(after, input.work_no) : stmt.all(after);
    return raws.map((r) => {
      const { work_no, ...cols } = r as Record<string, unknown> & { work_no: WorkNo };
      return { ...PostRow.parse(cols), work_no };
    });
  };

  const deadline = Date.now() + ctx.config.wait_for_event_timeout_ms;
  let rows: Array<PostRow & { work_no: WorkNo }>;
  let timedOut = false;
  for (;;) {
    const version = ctx.events.currentPostVersion;
    rows = query();
    if (rows.length > 0) break;
    const remaining = deadline - Date.now();
    if (remaining <= 0 || !isHubAcceptingRead(ctx)) {
      timedOut = true;
      break;
    }
    await ctx.events.waitForPost(version, remaining);
  }

  const hasMore = rows.length > WAIT_FOR_EVENT_MAX_EVENTS;
  const page = hasMore ? rows.slice(0, WAIT_FOR_EVENT_MAX_EVENTS) : rows;
  const external: ExternalItem[] = [];
  const events = page.map((p) => {
    external.push({ author_kind: p.author_kind, source: `post:${p.id}`, untrusted_text: p.summary });
    return {
      event_id: p.id,
      work_no: p.work_no,
      thread_seq: p.thread_seq,
      kind: p.kind,
      author_kind: p.author_kind,
      to: ToJson.parse(JSON.parse(p.to_json)),
      reply_to_post_id: p.reply_to_post_id,
      at: p.at,
      external_index: external.length - 1,
    };
  });
  const lastEventId = page.length > 0 ? (page[page.length - 1]?.id ?? after) : after;

  // 統括へ返した最後の出来事を記録する（work_no 指定の呼出しでは更新しない。2.1）
  // 実際に返した投稿の最大 id だけを渡す。0件なら更新しない（after_event_id で通知を消させない）
  const lastReturnedPostId = page.length > 0 ? page[page.length - 1]?.id : undefined;
  if (input.work_no === undefined && lastReturnedPostId !== undefined) {
    ctx.events.markDelivered(lastReturnedPostId);
  }
  const ticketIds = [...new Set(page.map((p) => p.ticket_id))];
  recordOperationLog(ctx.db, {
    at: ctx.now(),
    callerKind: caller.callerKind,
    callerRef: caller.callerRef,
    operation: 'wait_for_event',
    target: input.work_no ?? null,
    result: 'unchanged',
    rejectCategory: null,
    detail: { after_event_id: after, last_event_id: lastEventId, ticket_ids: ticketIds },
  });

  return makeUnchangedEnvelope<WaitForEventHubOutput>(
    { events, last_event_id: lastEventId, timed_out: timedOut, has_more: hasMore },
    external,
  );
}

// 9. get_board（PR-302）
export function handleGetBoard(
  ctx: OperationContext,
  caller: AuthenticatedCaller,
  input: GetBoardOrchestratorInput | GetBoardAssigneeInput,
): Envelope<GetBoardHubOutput> {
  const now = ctx.now();
  return withImmediateTransaction(ctx.db, () => {
    let env: Envelope<GetBoardHubOutput>;
    let target: string | null = null;
    let briefLog: Record<string, unknown> | null = null;

    if (caller.kind === 'orchestrator') {
      const orchInput = input as GetBoardOrchestratorInput;
      if (orchInput.scope === 'tickets') {
        target = orchInput.project ?? null;
        const proj = projectBoardTickets(ctx.db, orchInput.project);
        env = makeUnchangedEnvelope(proj.hub, proj.external);
      } else {
        target = orchInput.work_no;
        if (!verifyWorkNo(orchInput.work_no)) {
          env = makeRejectedEnvelope('invalid_input', 'invalid_work_no', '作業番号の検査数字が正しくありません');
        } else {
          const raw = ctx.db.prepare('SELECT * FROM tickets WHERE work_no = ?').get(orchInput.work_no);
          if (raw === undefined) {
            env = makeRejectedEnvelope(
              'precondition',
              'ticket_not_found',
              `チケット ${orchInput.work_no} が見つかりません`,
            );
          } else {
            const proj = projectBoardThreadOrQueue(ctx.db, {
              ticket: TicketRow.parse(raw),
              afterPostId: orchInput.after_post_id ?? 0,
              limit: orchInput.limit,
            });
            env = makeUnchangedEnvelope(proj.hub, proj.external);
          }
        }
      }
    } else {
      const assInput = input as GetBoardAssigneeInput;
      const ticket = TicketRow.parse(ctx.db.prepare('SELECT * FROM tickets WHERE id = ?').get(caller.ticketId));
      target = ticket.work_no;
      const proj = projectBoardThreadOrQueue(ctx.db, {
        ticket,
        afterPostId: assInput.after_post_id ?? 0,
        limit: assInput.limit,
        ...(assInput.scope === 'my_queue' ? { filterRole: caller.role as Role } : {}),
      });
      env = makeUnchangedEnvelope(proj.hub, proj.external);
      // 回答の起動の scope=thread だけに、依頼票を付ける（Issue 40）
      if (caller.kind === 'launch' && caller.launch.purpose === 'answer' && assInput.scope === 'thread') {
        const attached = attachBriefToEnvelope(
          env as Envelope<{ brief?: BriefPayload | undefined }>,
          ctx.jobs.getBrief(caller.launch.id),
        );
        env = attached.env as Envelope<GetBoardHubOutput>;
        briefLog = briefDetail(attached.result);
      }
    }

    recordOperationLog(ctx.db, {
      at: now,
      callerKind: caller.callerKind,
      callerRef: caller.callerRef,
      operation: 'get_board',
      target,
      result: env.outcome,
      rejectCategory: env.outcome === 'rejected' ? env.rejection.category : null,
      detail: briefLog,
    });
    return env;
  });
}

// 返す上限で、文字の途中にならない位置で切る（UTF-8 の継続バイトの手前まで戻る）
function truncateUtf8(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end);
}

// 13. read_deliverable（Issue 18。統括が、受理された納品の版のファイルの本文を読む）
export async function handleReadDeliverable(
  ctx: OperationContext,
  caller: AuthenticatedCaller,
  input: ReadDeliverableInput,
): Promise<Envelope<ReadDeliverableHubOutput>> {
  let successDetail: Record<string, unknown> | null = null;

  const run = async (): Promise<Envelope<ReadDeliverableHubOutput>> => {
    if (!verifyWorkNo(input.work_no)) {
      return makeRejectedEnvelope('invalid_input', 'invalid_work_no', '作業番号の検査数字が正しくありません');
    }
    if (!RelPath.safeParse(input.path).success) {
      return makeRejectedEnvelope('invalid_input', 'invalid_path', 'パスが不正です');
    }
    const rawTicket = ctx.db.prepare('SELECT * FROM tickets WHERE work_no = ?').get(input.work_no);
    if (rawTicket === undefined) {
      return makeRejectedEnvelope('precondition', 'ticket_not_found', `チケット ${input.work_no} が見つかりません`);
    }
    const ticket = TicketRow.parse(rawTicket);

    // 受理された版かを照合する（複数あれば id が最大の行）
    const rawDelivery = ctx.db
      .prepare(
        "SELECT * FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND delivery_commit = ? ORDER BY id DESC LIMIT 1",
      )
      .get(ticket.id, input.commit);
    if (rawDelivery === undefined) {
      const latest = ctx.db
        .prepare(
          "SELECT delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'design' ORDER BY id DESC LIMIT 1",
        )
        .get(ticket.id) as { delivery_commit: Commit | null } | undefined;
      return makeRejectedEnvelope(
        'target_mismatch',
        'commit_not_accepted_delivery',
        'このチケットで受理された納品の版ではありません',
        {
          current_target: {
            kind: 'commit',
            field: 'latest_design_delivery',
            value: latest?.delivery_commit ?? null,
          },
        },
      );
    }
    const delivery = DeliveryRow.parse(rawDelivery);
    const project = ProjectRow.parse(ctx.db.prepare('SELECT * FROM projects WHERE id = ?').get(ticket.project_id));

    // 読む前に大きさを確かめる
    let size: number | null;
    try {
      size = await ctx.git.fileSizeAt({ repo_path: project.repo_path, commit: input.commit, path: input.path });
    } catch {
      return makeRejectedEnvelope('precondition', 'not_readable', 'このファイルは読み取れません');
    }
    if (size === null) {
      return makeRejectedEnvelope('precondition', 'path_not_found', 'その版にパスがありません');
    }
    if (size > READ_DELIVERABLE_MAX_READ_BYTES) {
      return makeRejectedEnvelope(
        'precondition',
        'too_large',
        `読込みの上限（${READ_DELIVERABLE_MAX_READ_BYTES} バイト）を超えています`,
      );
    }

    let text: string | null;
    try {
      text = await ctx.git.readFileAt({ repo_path: project.repo_path, commit: input.commit, path: input.path });
    } catch {
      return makeRejectedEnvelope('precondition', 'not_readable', 'このファイルは読み取れません');
    }
    if (text === null) {
      return makeRejectedEnvelope('precondition', 'path_not_found', 'その版にパスがありません');
    }

    const full = Buffer.from(text, 'utf8');
    const returned = truncateUtf8(full, READ_DELIVERABLE_MAX_RETURN_BYTES);
    const truncated = returned.length < full.length;
    const sha256 = createHash('sha256').update(full).digest('hex');
    const hub: ReadDeliverableHubOutput = {
      work_no: input.work_no,
      commit: input.commit,
      phase: delivery.phase,
      delivery_id: delivery.id,
      bytes: full.length,
      returned_bytes: returned.length,
      truncated,
      sha256,
      external_index: 0,
      notice: READ_DELIVERABLE_NOTICE,
    };
    successDetail = {
      commit: input.commit,
      path: input.path,
      delivery_id: delivery.id,
      phase: delivery.phase,
      bytes: hub.bytes,
      returned_bytes: hub.returned_bytes,
      truncated,
      sha256,
    };
    return makeUnchangedEnvelope(hub, [
      {
        author_kind: 'assignee',
        source: `deliverable:${delivery.id}:${input.commit}:${input.path}`,
        untrusted_text: returned.toString('utf8'),
      },
    ]);
  };

  const env = await run();
  recordOperationLog(ctx.db, {
    at: ctx.now(),
    callerKind: caller.callerKind,
    callerRef: caller.callerRef,
    operation: 'read_deliverable',
    target: input.work_no,
    result: env.outcome,
    rejectCategory: env.outcome === 'rejected' ? env.rejection.category : null,
    detail: env.outcome === 'rejected' ? { condition: env.rejection.condition } : successDetail,
  });
  return env;
}

// 10. submit_approval_request（PR-206）
export function handleSubmitApprovalRequest(
  ctx: OperationContext,
  caller: AuthenticatedCaller,
  input: SubmitApprovalRequestInput,
): Envelope<SubmitApprovalRequestHubOutput> {
  const { idempotency_key: idemKey, ...rest } = input;
  return executeIdempotentSync(ctx, caller, 'submit_approval_request', idemKey, rest, input.work_no, () => {
    if (!verifyWorkNo(input.work_no)) {
      return makeRejectedEnvelope('invalid_input', 'invalid_work_no', '作業番号の検査数字が正しくありません');
    }
    if (!RelPath.safeParse(input.design_doc_path).success) {
      return makeRejectedEnvelope('invalid_input', 'invalid_design_doc_path', '設計書パスが不正です');
    }

    const rawTicket = ctx.db.prepare('SELECT * FROM tickets WHERE work_no = ?').get(input.work_no);
    if (rawTicket === undefined) {
      return makeRejectedEnvelope('precondition', 'ticket_not_found', `チケット ${input.work_no} が見つかりません`);
    }
    const ticket = TicketRow.parse(rawTicket);
    const notAccepting = checkTicketAcceptable(ctx, caller);
    if (notAccepting !== null) return notAccepting;

    if (ticket.state !== 'designing') {
      return makeRejectedEnvelope(
        'state_mismatch',
        'state_not_designing',
        '設計中（designing）でのみ承認依頼できます',
        {
          current_state: ticket.state,
        },
      );
    }

    if (ctx.jobs.isBranchUpdatePending(ticket.id) || ctx.jobs.isBranchUpdateFailed(ticket.id)) {
      return makeRejectedEnvelope(
        'transient',
        'branch_update_pending',
        '設計納品後の作業ブランチ更新が完了していません',
      );
    }

    // 最新の戻り通番 R = MAX(DT-04.seq WHERE ticket_id = 対象 AND transition_no IN (6, 12))
    const rRow = ctx.db
      .prepare('SELECT MAX(seq) AS max_seq FROM transitions WHERE ticket_id = ? AND transition_no IN (6, 12)')
      .get(ticket.id) as { max_seq: number | null };
    const rSeq = rRow.max_seq;

    const designDeliveries = ctx.db
      .prepare(
        "SELECT * FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'design' ORDER BY id DESC",
      )
      .all(ticket.id)
      .map((r) => DeliveryRow.parse(r));

    let validDesignDelivery: DeliveryRow | null = null;
    for (const deliv of designDeliveries) {
      if (rSeq === null) {
        validDesignDelivery = deliv;
        break;
      }
      // 起動行に対応する launch_prepare 記録の遷移通番が R 以上か確認する（§5）
      const prepLog = ctx.db
        .prepare(
          "SELECT detail FROM operation_log WHERE operation = 'launch_prepare' AND target = ? ORDER BY id DESC LIMIT 1",
        )
        .get(`launch:${deliv.launch_id}`) as { detail: string | null } | undefined;
      if (prepLog === undefined || prepLog.detail === null) {
        return makeRejectedEnvelope('precondition', 'launch_prepare_missing', '設計納品の起動準備記録が見つかりません');
      }
      const parsedDetail = JSON.parse(prepLog.detail) as { ticket_id?: number; transition_seq?: number };
      if (parsedDetail.ticket_id !== ticket.id || typeof parsedDetail.transition_seq !== 'number') {
        return makeRejectedEnvelope('precondition', 'launch_prepare_invalid', '起動準備記録の整合性が取れません');
      }
      if (parsedDetail.transition_seq >= rSeq) {
        validDesignDelivery = deliv;
        break;
      }
    }

    if (validDesignDelivery === null || validDesignDelivery.delivery_commit === null) {
      return makeRejectedEnvelope('precondition', 'design_delivery_missing', '有効な設計納品がありません');
    }

    const designFollowup = getDeliveryFollowupState(ctx.db, validDesignDelivery.id);
    if (
      (designFollowup !== null &&
        (designFollowup.latestStatus === 'waiting' || designFollowup.latestStatus === 'failed')) ||
      (designFollowup === null && hasLegacyBranchUpdateFailure(ctx.db, ticket.id, validDesignDelivery.delivery_commit))
    ) {
      return makeRejectedEnvelope(
        'transient',
        'branch_update_pending',
        '設計納品後の作業ブランチ更新が完了していません',
      );
    }

    // 対応する納品投稿から先頭参照の設計書パスを取得する
    const delivPostRaw = ctx.db
      .prepare(
        "SELECT * FROM posts WHERE ticket_id = ? AND kind = 'delivery' AND author_kind = 'hub' AND author_ref = ?",
      )
      .get(ticket.id, `delivery:${validDesignDelivery.id}`);
    if (delivPostRaw === undefined) {
      return makeRejectedEnvelope('precondition', 'delivery_post_missing', '設計納品の投稿が見つかりません');
    }
    const delivPost = PostRow.parse(delivPostRaw);
    const refs = RefsJson.parse(JSON.parse(delivPost.refs_json));
    const deliveredDocPath = refs[0]?.path;

    if (validDesignDelivery.delivery_commit !== input.design_commit || deliveredDocPath !== input.design_doc_path) {
      return makeRejectedEnvelope(
        'target_mismatch',
        'design_delivery_mismatch',
        '最新の設計納品コミットまたは設計書パスと一致しません',
        {
          current_target: {
            kind: 'commit',
            field: 'latest_design_delivery',
            value: validDesignDelivery.delivery_commit,
          },
        },
      );
    }

    // open_questions の構造検証
    const qNoSet = new Set<string>();
    for (const q of input.open_questions) {
      if (qNoSet.has(q.question_no)) {
        return makeRejectedEnvelope(
          'invalid_input',
          'duplicate_question_no',
          `質問番号 ${q.question_no} が重複しています`,
        );
      }
      qNoSet.add(q.question_no);

      const optIds = new Set<string>();
      for (const opt of q.options) {
        if (optIds.has(opt.id)) {
          return makeRejectedEnvelope('invalid_input', 'duplicate_option_id', `選択肢ID ${opt.id} が重複しています`);
        }
        optIds.add(opt.id);
      }
      if (q.recommended_option !== undefined && !optIds.has(q.recommended_option)) {
        return makeRejectedEnvelope(
          'invalid_input',
          'recommended_option_not_found',
          `推奨選択肢 ${q.recommended_option} が選択肢に含まれていません`,
        );
      }
      if (q.options.length === 0 && !q.free_text_allowed) {
        return makeRejectedEnvelope(
          'invalid_input',
          'no_answer_method',
          `質問 ${q.question_no} に回答手段がありません`,
        );
      }
    }

    const now = ctx.now();
    const reqRes = ctx.db
      .prepare(
        `INSERT INTO approval_requests (
          ticket_id, design_commit, design_doc_path, key_points, deferred_points, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, 'orchestrator', ?)`,
      )
      .run(ticket.id, input.design_commit, input.design_doc_path, input.key_points, input.deferred_points, now);
    const requestId = Number(reqRes.lastInsertRowid);

    const insertQ = ctx.db.prepare(
      `INSERT INTO open_questions (
        request_id, question_no, question, options_json,
        recommended_option, recommendation_reason, free_text_allowed,
        answer_option, answer_text, answered_record_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
    );
    for (const q of input.open_questions) {
      insertQ.run(
        requestId,
        q.question_no,
        q.question,
        JSON.stringify(q.options),
        q.recommended_option ?? null,
        q.recommendation_reason ?? null,
        q.free_text_allowed ? 1 : 0,
      );
    }

    applyTransition(ctx.db, {
      ticketId: ticket.id,
      transitionNo: 4,
      operation: 'submit_approval_request',
      actor: 'orchestrator',
      toState: 'awaiting_design_approval',
      actorKind: 'orchestrator',
      actorRef: 'orchestrator',
      evidenceKind: 'approval_request',
      evidenceRef: String(requestId),
      at: now,
    });

    return makeAcceptedEnvelope<SubmitApprovalRequestHubOutput>({
      state: 'awaiting_design_approval',
      transition_no: 4,
      request_id: requestId,
    });
  });
}

// 11. declare_mergeable（PR-211）
export async function handleDeclareMergeable(
  ctx: OperationContext,
  caller: AuthenticatedCaller,
  input: DeclareMergeableInput,
): Promise<Envelope<DeclareMergeableHubOutput>> {
  const { idempotency_key: idemKey, ...rest } = input;
  const digest = computeIdempotencyDigest('declare_mergeable', rest);
  const now = ctx.now();

  const pre = withImmediateTransaction(ctx.db, () => {
    const idem = beginIdempotency(ctx.db, {
      callerKind: caller.callerKind,
      callerRef: caller.callerRef,
      idemKey,
      operation: 'declare_mergeable',
      contentDigest: digest,
      now,
    });
    if (idem.kind !== 'acquired') {
      return idem;
    }

    const finishReject = (
      category: RejectCategory,
      condition: string,
      message: string,
      extra?: { current_state?: TicketRow['state']; current_target?: CurrentTarget },
    ) =>
      recordAsyncPreReject<DeclareMergeableHubOutput>(
        ctx,
        caller,
        'declare_mergeable',
        idemKey,
        input.work_no,
        now,
        category,
        condition,
        message,
        extra,
      );

    if (!verifyWorkNo(input.work_no)) {
      return finishReject('invalid_input', 'invalid_work_no', '作業番号の検査数字が正しくありません');
    }
    const rawTicket = ctx.db.prepare('SELECT * FROM tickets WHERE work_no = ?').get(input.work_no);
    if (rawTicket === undefined) {
      return finishReject('precondition', 'ticket_not_found', `チケット ${input.work_no} が見つかりません`);
    }
    const ticket = TicketRow.parse(rawTicket);
    const notAccepting = checkTicketAcceptable(ctx, caller);
    if (notAccepting !== null) {
      finishIdempotency(ctx.db, {
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        idemKey,
        status: 'retryable',
        responseJson: JSON.stringify(notAccepting),
        now,
      });
      recordOperationLog(ctx.db, {
        at: now,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation: 'declare_mergeable',
        target: ticket.work_no,
        result: 'rejected',
        rejectCategory: 'not_accepting',
        detail: { condition: notAccepting.outcome === 'rejected' ? notAccepting.rejection.condition : 'not_accepting' },
      });
      return { kind: 'done' as const, env: notAccepting };
    }

    if (ticket.state !== 'accepting') {
      return finishReject('state_mismatch', 'state_not_accepting', 'マージ可能宣言は検収中でのみ行えます', {
        current_state: ticket.state,
      });
    }
    if (ticket.approval_scope !== 'until_merge_declaration') {
      return finishReject('precondition', 'scope_insufficient', '承認スコープが不足しています');
    }

    const passRecord = ctx.db
      .prepare(
        "SELECT seq FROM approval_records WHERE ticket_id = ? AND kind = 'acceptance_pass' AND invalidated_at IS NULL ORDER BY seq DESC LIMIT 1",
      )
      .get(ticket.id) as { seq: number } | undefined;
    if (passRecord === undefined || ticket.accepted_commit === null) {
      return finishReject('precondition', 'acceptance_pass_missing', '有効な検収合格がありません');
    }

    const latestBuild = ctx.db
      .prepare(
        "SELECT id, delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'build' ORDER BY id DESC LIMIT 1",
      )
      .get(ticket.id) as { id: number; delivery_commit: Commit | null } | undefined;

    if (input.target_commit !== ticket.accepted_commit || latestBuild?.delivery_commit !== ticket.accepted_commit) {
      return finishReject(
        'target_mismatch',
        'accepted_commit_mismatch',
        '宣言対象コミット・検収合格版・最新製造納品版が一致しません',
        { current_target: { kind: 'commit', field: 'accepted_commit', value: ticket.accepted_commit } },
      );
    }

    const buildFollowup = getDeliveryFollowupState(ctx.db, latestBuild.id);
    const isNewBuildDeliv = buildFollowup !== null;
    if (
      ctx.jobs.isBranchUpdatePending(ticket.id) ||
      ctx.jobs.isBranchUpdateFailed(ticket.id) ||
      (buildFollowup !== null &&
        (buildFollowup.latestStatus === 'waiting' || buildFollowup.latestStatus === 'failed')) ||
      !hasValidCheckRunForDelivery(ctx.db, ticket.id, latestBuild.id, ticket.accepted_commit, isNewBuildDeliv)
    ) {
      return finishReject('precondition', 'checks_not_finished', '合格版の検査が終了していません');
    }

    if (!ctx.jobs.tryAcquireTicketLock(ticket.id)) {
      return finishReject('transient', 'ticket_locked', '対象チケットの別処理が進行中です');
    }

    const project = ProjectRow.parse(ctx.db.prepare('SELECT * FROM projects WHERE id = ?').get(ticket.project_id));
    return { kind: 'proceed' as const, ticket, project };
  });

  if (pre.kind !== 'proceed') {
    return resolveAsyncPreResult(ctx, caller, 'declare_mergeable', input.work_no, pre);
  }

  const { ticket, project } = pre;
  try {
    let workHead: Commit | null = null;
    try {
      workHead = await ctx.git.branchHead({
        repo_path: project.repo_path,
        branch: ticket.work_branch,
      });
    } catch {
      const env = makeRejectedEnvelope<DeclareMergeableHubOutput>(
        'transient',
        'branch_head_failed',
        '作業ブランチの先頭確認に失敗しました',
      );
      const logAt = ctx.now();
      withImmediateTransaction(ctx.db, () => {
        finishIdempotency(ctx.db, {
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          idemKey,
          status: 'retryable',
          responseJson: JSON.stringify(env),
          now: logAt,
        });
        recordOperationLog(ctx.db, {
          at: logAt,
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          operation: 'declare_mergeable',
          target: ticket.work_no,
          result: 'rejected',
          rejectCategory: 'transient',
          detail: { condition: 'branch_head_failed' },
        });
      });
      return env;
    }

    if (workHead !== ticket.accepted_commit) {
      const env = makeRejectedEnvelope<DeclareMergeableHubOutput>(
        'target_mismatch',
        'work_branch_head_mismatch',
        '本線の作業ブランチ先頭が検収合格版と一致しません',
        { current_target: { kind: 'commit', field: 'work_branch_head', value: workHead } },
      );
      const logAt = ctx.now();
      withImmediateTransaction(ctx.db, () => {
        finishIdempotency(ctx.db, {
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          idemKey,
          status: 'rejected',
          responseJson: JSON.stringify(env),
          now: logAt,
        });
        recordOperationLog(ctx.db, {
          at: logAt,
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          operation: 'declare_mergeable',
          target: ticket.work_no,
          result: 'rejected',
          rejectCategory: 'target_mismatch',
          detail: { condition: 'work_branch_head_mismatch' },
        });
      });
      return env;
    }

    const commitAt = ctx.now();
    return withImmediateTransaction(ctx.db, () => {
      const finishTxReject = (
        category: RejectCategory,
        condition: string,
        message: string,
        extra?: { current_state?: TicketRow['state']; current_target?: CurrentTarget },
      ): Envelope<DeclareMergeableHubOutput> => {
        const rej = makeRejectedEnvelope<DeclareMergeableHubOutput>(category, condition, message, extra);
        const status = category === 'transient' || category === 'not_accepting' ? 'retryable' : 'rejected';
        finishIdempotency(ctx.db, {
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          idemKey,
          status,
          responseJson: JSON.stringify(rej),
          now: commitAt,
        });
        recordOperationLog(ctx.db, {
          at: commitAt,
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          operation: 'declare_mergeable',
          target: ticket.work_no,
          result: 'rejected',
          rejectCategory: category,
          detail: { condition },
        });
        return rej;
      };

      const currentTicket = TicketRow.parse(ctx.db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id));
      const txNotAccepting = checkTicketAcceptable(ctx, caller);
      if (txNotAccepting !== null) {
        finishIdempotency(ctx.db, {
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          idemKey,
          status: 'retryable',
          responseJson: JSON.stringify(txNotAccepting),
          now: commitAt,
        });
        recordOperationLog(ctx.db, {
          at: commitAt,
          callerKind: caller.callerKind,
          callerRef: caller.callerRef,
          operation: 'declare_mergeable',
          target: currentTicket.work_no,
          result: 'rejected',
          rejectCategory: 'not_accepting',
          detail: {
            condition: txNotAccepting.outcome === 'rejected' ? txNotAccepting.rejection.condition : 'not_accepting',
          },
        });
        return txNotAccepting;
      }

      if (currentTicket.state !== 'accepting') {
        return finishTxReject('state_mismatch', 'state_changed', '宣言確定前にチケット状態が変化しました', {
          current_state: currentTicket.state,
        });
      }
      if (currentTicket.approval_scope !== 'until_merge_declaration') {
        return finishTxReject('precondition', 'scope_insufficient', '承認スコープが不足しています');
      }

      const txPassRecord = ctx.db
        .prepare(
          "SELECT seq FROM approval_records WHERE ticket_id = ? AND kind = 'acceptance_pass' AND invalidated_at IS NULL ORDER BY seq DESC LIMIT 1",
        )
        .get(currentTicket.id) as { seq: number } | undefined;
      if (txPassRecord === undefined || currentTicket.accepted_commit === null) {
        return finishTxReject('precondition', 'acceptance_pass_missing', '有効な検収合格がありません');
      }

      const txLatestBuild = ctx.db
        .prepare(
          "SELECT id, delivery_commit FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'build' ORDER BY id DESC LIMIT 1",
        )
        .get(currentTicket.id) as { id: number; delivery_commit: Commit | null } | undefined;

      if (
        input.target_commit !== currentTicket.accepted_commit ||
        txLatestBuild?.delivery_commit !== currentTicket.accepted_commit
      ) {
        return finishTxReject(
          'target_mismatch',
          'accepted_commit_mismatch',
          '宣言対象コミット・検収合格版・最新製造納品版が一致しません',
          { current_target: { kind: 'commit', field: 'accepted_commit', value: currentTicket.accepted_commit } },
        );
      }

      const txBuildFollowup = getDeliveryFollowupState(ctx.db, txLatestBuild.id);
      const isTxNewBuildDeliv = txBuildFollowup !== null;
      if (
        ctx.jobs.isBranchUpdatePending(currentTicket.id) ||
        ctx.jobs.isBranchUpdateFailed(currentTicket.id) ||
        (txBuildFollowup !== null &&
          (txBuildFollowup.latestStatus === 'waiting' || txBuildFollowup.latestStatus === 'failed')) ||
        !hasValidCheckRunForDelivery(
          ctx.db,
          currentTicket.id,
          txLatestBuild.id,
          currentTicket.accepted_commit,
          isTxNewBuildDeliv,
        )
      ) {
        return finishTxReject('precondition', 'checks_not_finished', '合格版の検査が終了していません');
      }

      ctx.db
        .prepare("UPDATE tickets SET merge_check = 'unchecked', updated_at = ? WHERE id = ?")
        .run(commitAt, currentTicket.id);

      applyTransition(ctx.db, {
        ticketId: currentTicket.id,
        transitionNo: 13,
        operation: 'declare_mergeable',
        actor: 'orchestrator',
        toState: 'awaiting_merge',
        actorKind: 'orchestrator',
        actorRef: 'orchestrator',
        evidenceKind: 'approval_record',
        evidenceRef: String(txPassRecord.seq),
        at: commitAt,
      });

      const okEnv = makeAcceptedEnvelope<DeclareMergeableHubOutput>({
        state: 'awaiting_merge',
        transition_no: 13,
      });
      finishIdempotency(ctx.db, {
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        idemKey,
        status: 'accepted',
        responseJson: JSON.stringify(okEnv),
        now: commitAt,
      });
      recordOperationLog(ctx.db, {
        at: commitAt,
        callerKind: caller.callerKind,
        callerRef: caller.callerRef,
        operation: 'declare_mergeable',
        target: currentTicket.work_no,
        result: 'accepted',
        rejectCategory: null,
        detail: null,
      });
      return okEnv;
    });
  } catch (err) {
    return finishAsyncError<DeclareMergeableHubOutput>(ctx, caller, 'declare_mergeable', idemKey, ticket.work_no, err);
  } finally {
    ctx.jobs.releaseTicketLock(ticket.id);
  }
}
