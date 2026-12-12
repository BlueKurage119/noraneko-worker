import type { DatabaseSync } from 'node:sqlite';
import type { DeliveryRef, IsoTime, WorkNo } from '../contracts/common.ts';
import {
  type Actor,
  type ApprovalScope,
  type AuthorKind,
  type PauseReason,
  type PostKind,
  type Route,
  stateLabel,
  type TicketState,
} from '../contracts/domain.ts';
import { LedgerTransitionRow, PausedStateSnapshotJson, TicketRow } from '../contracts/ledger-schema.ts';
import type { TriggerOp } from '../contracts/transitions.ts';
import { enqueueCommitItem } from './commit-hooks.ts';
import { getTransitionRow } from './transition-table.ts';

export type EvidenceKind =
  | 'approval_record'
  | 'delivery'
  | 'verdict'
  | 'approval_request'
  | 'check_run'
  | 'merge_evidence';

export interface InsertPostParams {
  ticketId: number;
  kind: PostKind;
  authorKind: AuthorKind;
  authorRef: string;
  to: readonly ('orchestrator' | 'design' | 'build' | 'accept' | 'supervisor')[];
  summary: string;
  refs: readonly DeliveryRef[];
  at: IsoTime;
  // 回答の投稿に限り、回答先の質問の投稿 ID
  replyToPostId?: number | null;
}

// DT-09 へ投稿を1件追記し、採番された post_id と thread_seq を返す
export function insertPost(db: DatabaseSync, params: InsertPostParams): { postId: number; threadSeq: number } {
  const row = db
    .prepare('SELECT COALESCE(MAX(thread_seq), 0) AS max_seq FROM posts WHERE ticket_id = ?')
    .get(params.ticketId) as { max_seq: number };
  const nextThreadSeq = row.max_seq + 1;

  const res = db
    .prepare(
      `INSERT INTO posts (
        ticket_id, thread_seq, kind, author_kind, author_ref, to_json, summary, refs_json, at, reply_to_post_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      params.ticketId,
      nextThreadSeq,
      params.kind,
      params.authorKind,
      params.authorRef,
      JSON.stringify(params.to),
      params.summary,
      JSON.stringify(params.refs),
      params.at,
      params.replyToPostId ?? null,
    );

  // 確定の後に、待っている統括へ知らせる（commit-hooks.ts）
  enqueueCommitItem(db, { type: 'post' });

  return {
    postId: Number(res.lastInsertRowid),
    threadSeq: nextThreadSeq,
  };
}

export interface ApplyTransitionParams {
  ticketId: number;
  transitionNo: number;
  operation: TriggerOp;
  actor: Actor;
  toState: TicketState;
  toScope?: ApprovalScope | null;
  fromReturnCountOverride?: number;
  toReturnCount?: number;
  actorKind: AuthorKind;
  actorRef: string;
  evidenceKind: EvidenceKind | null;
  evidenceRef: string | null;
  at: IsoTime;
  noticeSummary?: string;
  // 一時停止（遷移 No.20）へ移すときの停止の理由（tickets.pause_reasons_json に入れる）
  pauseReasons?: readonly PauseReason[];
}

// 遷移表の照合を行い、tickets 更新・DT-04 追記・ハブ通知投稿を同一トランザクション内で実行する
export function applyTransition(db: DatabaseSync, params: ApplyTransitionParams): { seq: number; ticketSeq: number } {
  const def = getTransitionRow(params.transitionNo);
  if (!def.inFirstScope) {
    throw new Error(`遷移 No.${params.transitionNo} は最初の範囲の対象外です`);
  }

  // 操作と実行者の組が遷移表の commit 段、又は altCommits のどれかに存在するか検証する
  const commitStep = def.steps[def.steps.length - 1];
  const commitCandidates = [...(commitStep === undefined ? [] : [commitStep]), ...(def.altCommits ?? [])];
  if (!commitCandidates.some((c) => c.op === params.operation && c.actor === params.actor)) {
    throw new Error(
      `遷移 No.${params.transitionNo} の操作・実行者が一致しません（期待=${commitCandidates.map((c) => `${c.op}@${c.actor}`).join('、')}, 実際=${params.operation}@${params.actor}）`,
    );
  }

  const rawTicket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(params.ticketId);
  if (rawTicket === undefined) {
    throw new Error(`チケット id=${params.ticketId} が見つかりません`);
  }
  const ticket = TicketRow.parse(rawTicket);

  // 遷移元の状態検証（No.1 は起票直後のため from === 'none'、テーブル上は 'opened' で挿入済み）
  const isCreation = params.transitionNo === 1;
  if (def.from === 'none') {
    if (ticket.last_transition_seq !== 0) {
      throw new Error(`遷移 No.1 は新規起票時にのみ実行できます（last_transition_seq=${ticket.last_transition_seq}）`);
    }
  } else {
    if (!def.from.includes(ticket.state)) {
      throw new Error(`遷移 No.${params.transitionNo} の遷移元状態が不正です（現在=${ticket.state}）`);
    }
  }

  // ルート検証
  if (!def.routes.includes(ticket.route)) {
    throw new Error(`遷移 No.${params.transitionNo} はルート ${ticket.route} では許可されていません`);
  }

  // 遷移先の検証
  if (def.to.kind === 'states') {
    if (!def.to.states.includes(params.toState)) {
      throw new Error(`遷移 No.${params.transitionNo} の遷移先 ${params.toState} が表と一致しません`);
    }
  }
  // 一時停止からの再開（paused_from）は、停止前の状態へだけ戻れる
  if (def.to.kind === 'paused_from' && params.toState !== ticket.paused_from_state) {
    throw new Error(
      `遷移 No.${params.transitionNo} の遷移先 ${params.toState} が停止前の状態（${ticket.paused_from_state}）と一致しません`,
    );
  }
  if (params.transitionNo === 29 && params.toState !== ticket.state) {
    throw new Error('遷移 No.29 は遷移元と同じ状態へのみ遷移できます');
  }

  const fromState: TicketState | null = isCreation ? null : ticket.state;
  const fromRoute: Route | null = isCreation ? null : ticket.route;
  const fromScope: ApprovalScope | null = isCreation ? null : ticket.approval_scope;
  const toScope: ApprovalScope | null = params.toScope !== undefined ? params.toScope : ticket.approval_scope;
  const fromReturnCount: number | null = isCreation ? null : (params.fromReturnCountOverride ?? ticket.return_count);
  const toReturnCount: number = params.toReturnCount ?? ticket.return_count;

  const seqRow = db
    .prepare(
      `SELECT
        (SELECT COALESCE(MAX(seq), 0) FROM transitions) AS max_seq,
        (SELECT COALESCE(MAX(ticket_seq), 0) FROM transitions WHERE ticket_id = ?) AS max_ticket_seq`,
    )
    .get(params.ticketId) as { max_seq: number; max_ticket_seq: number };

  const nextSeq = seqRow.max_seq + 1;
  const nextTicketSeq = seqRow.max_ticket_seq + 1;

  // 遷移前・遷移後の停止情報を PausedStateSnapshotJson で検証して記録する（Issue 50 の 2.8）
  const fromPausedJson: string | null =
    ticket.state === 'paused'
      ? JSON.stringify(
          PausedStateSnapshotJson.parse({
            paused_from_state: ticket.paused_from_state,
            pause_reasons: JSON.parse(ticket.pause_reasons_json) as PauseReason[],
          }),
        )
      : null;

  const nextPauseReasons: readonly PauseReason[] = params.pauseReasons ?? [];
  const toPausedJson: string | null =
    params.toState === 'paused' && !isCreation
      ? JSON.stringify(
          PausedStateSnapshotJson.parse({
            paused_from_state: ticket.state,
            pause_reasons: [...nextPauseReasons],
          }),
        )
      : null;

  const validatedRow = LedgerTransitionRow.parse({
    seq: nextSeq,
    ticket_id: params.ticketId,
    ticket_seq: nextTicketSeq,
    transition_no: params.transitionNo,
    operation: params.operation,
    from_state: fromState,
    to_state: params.toState,
    from_route: fromRoute,
    to_route: ticket.route,
    from_scope: fromScope,
    to_scope: toScope,
    from_return_count: fromReturnCount,
    to_return_count: toReturnCount,
    from_paused_json: fromPausedJson,
    to_paused_json: toPausedJson,
    actor_kind: params.actorKind,
    actor_ref: params.actorRef,
    evidence_kind: params.evidenceKind,
    evidence_ref: params.evidenceRef,
    at: params.at,
  });

  db.prepare(
    `INSERT INTO transitions (
      seq, ticket_id, ticket_seq, transition_no, operation,
      from_state, to_state, from_route, to_route, from_scope, to_scope,
      from_return_count, to_return_count, from_paused_json, to_paused_json,
      actor_kind, actor_ref, evidence_kind, evidence_ref, at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    validatedRow.seq,
    validatedRow.ticket_id,
    validatedRow.ticket_seq,
    validatedRow.transition_no,
    validatedRow.operation,
    validatedRow.from_state,
    validatedRow.to_state,
    validatedRow.from_route,
    validatedRow.to_route,
    validatedRow.from_scope,
    validatedRow.to_scope,
    validatedRow.from_return_count,
    validatedRow.to_return_count,
    validatedRow.from_paused_json,
    validatedRow.to_paused_json,
    validatedRow.actor_kind,
    validatedRow.actor_ref,
    validatedRow.evidence_kind,
    validatedRow.evidence_ref,
    validatedRow.at,
  );

  db.prepare(
    `UPDATE tickets
     SET state = ?, approval_scope = ?, return_count = ?, last_transition_seq = ?, updated_at = ?
     WHERE id = ?`,
  ).run(params.toState, toScope, toReturnCount, nextSeq, params.at, params.ticketId);

  // 一時停止へ移すときは、停止前の状態と停止の理由を残す（表D3-5。Issue 16）
  if (params.toState === 'paused' && !isCreation) {
    db.prepare('UPDATE tickets SET paused_from_state = ?, pause_reasons_json = ? WHERE id = ?').run(
      ticket.state,
      JSON.stringify(nextPauseReasons),
      params.ticketId,
    );
  }

  // 一時停止から出るときは、停止前の状態と停止の理由を消す（Issue 28）
  if (ticket.state === 'paused' && params.toState !== 'paused') {
    db.prepare("UPDATE tickets SET paused_from_state = NULL, pause_reasons_json = '[]' WHERE id = ?").run(
      params.ticketId,
    );
  }

  // 遷移ごとにハブ名義の通知を投稿する
  const defaultSummary = isCreation
    ? `状態を「${stateLabel[params.toState]}」で起票しました（遷移 No.1）`
    : `状態が「${stateLabel[ticket.state]}」から「${stateLabel[params.toState]}」へ遷移しました（遷移 No.${params.transitionNo}）`;

  const notice = insertPost(db, {
    ticketId: params.ticketId,
    kind: 'notice',
    authorKind: 'hub',
    authorRef: 'hub',
    to: ['orchestrator'],
    summary: params.noticeSummary ?? defaultSummary,
    refs: [],
    at: params.at,
  });

  // 監督の手が要る状態（判子待ち・一時停止）へ移ったことを、確定の後に知らせる（2.2）
  if (
    params.toState === 'awaiting_design_approval' ||
    params.toState === 'awaiting_merge' ||
    params.toState === 'paused'
  ) {
    enqueueCommitItem(db, {
      type: 'attention',
      ticketId: params.ticketId,
      workNo: ticket.work_no as WorkNo,
      toState: params.toState,
      postId: notice.postId,
      at: params.at,
    });
  }

  return { seq: nextSeq, ticketSeq: nextTicketSeq };
}
