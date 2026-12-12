import type { DatabaseSync } from 'node:sqlite';
import type { Commit, HubConfig, IsoTime } from '../contracts/common.ts';
import type { Phase } from '../contracts/domain.ts';
import { DeliveryRow, OperationLogRow, type TicketRow } from '../contracts/ledger-schema.ts';
import { listTicketUnconfirmedCheckRuns } from './confirm-ended.ts';
import { recordOperationLog } from './ledger.ts';

// 遷移等による起動予約（launch_reservations）を台帳に記録する（Issue 50 の 2.4.1）。
// 新規に waiting 行を挿入した場合 true、同じ (slot_id, trigger_seq) が既に存在する場合は false を返す。
export function enqueueLaunchReservation(
  db: DatabaseSync,
  params: {
    ticketId: number;
    slotId: number;
    phase: Phase;
    rosterVersion: number;
    expectedMaxGen: number;
    triggerSeq: number;
    at: IsoTime;
  },
): boolean {
  const existing = db
    .prepare('SELECT id FROM launch_reservations WHERE slot_id = ? AND trigger_seq = ?')
    .get(params.slotId, params.triggerSeq) as { id: number } | undefined;
  if (existing !== undefined) {
    return false;
  }

  // 同じ枠に別の古い waiting がある場合は、前提が変わったため cancelled にしてから新しい予約を置く
  db.prepare(
    `UPDATE launch_reservations
     SET status = 'cancelled', closed_at = ?, close_reason = 'superseded'
     WHERE slot_id = ? AND status = 'waiting'`,
  ).run(params.at, params.slotId);

  db.prepare(
    `INSERT INTO launch_reservations (
       ticket_id, slot_id, phase, roster_version, expected_max_gen, trigger_seq, created_at,
       status, closed_at, close_reason, launch_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', NULL, NULL, NULL)`,
  ).run(
    params.ticketId,
    params.slotId,
    params.phase,
    params.rosterVersion,
    params.expectedMaxGen,
    params.triggerSeq,
    params.at,
  );
  return true;
}

// チケットの待ち予約（launch_reservations の waiting と wake_requests の pending/reserved）を閉じる（2.2・2.4.1）
export function cancelTicketPendingReservationsAndWakes(
  db: DatabaseSync,
  ticketId: number,
  at: IsoTime,
  closeReason: string,
): void {
  db.prepare(
    `UPDATE launch_reservations
     SET status = 'cancelled', closed_at = ?, close_reason = ?
     WHERE ticket_id = ? AND status = 'waiting'`,
  ).run(at, closeReason, ticketId);

  db.prepare(
    `UPDATE wake_requests
     SET status = 'superseded', closed_at = ?, close_reason = ?
     WHERE ticket_id = ? AND status IN ('pending', 'reserved')`,
  ).run(at, closeReason, ticketId);
}

// ---- 操作記録ベースの納品後処理（Issue 50 の 2.7） ----

export interface DeliveryFollowupInitial {
  ticket_id: number;
  phase: 'design' | 'build';
  work_branch: string;
  delivery_commit: Commit;
  expected_old: Commit | null;
  trigger_seq: number;
}

export type DeliveryFollowupStatus = 'waiting' | 'failed' | 'completed' | 'cancelled';

export interface DeliveryFollowupState {
  deliveryId: number;
  initial: DeliveryFollowupInitial;
  latestStatus: DeliveryFollowupStatus;
  latestStage?: string;
  latestCondition?: string;
  latestAt: IsoTime;
  firstLogId: number;
  latestLogId: number;
}

export function recordDeliveryFollowupWaiting(
  db: DatabaseSync,
  params: {
    deliveryId: number;
    ticketId: number;
    phase: 'design' | 'build';
    workBranch: string;
    deliveryCommit: Commit;
    expectedOld: Commit | null;
    triggerSeq: number;
    at: IsoTime;
    reason?: string;
  },
): void {
  recordOperationLog(db, {
    at: params.at,
    callerKind: 'hub',
    callerRef: 'hub',
    operation: 'delivery_followup',
    target: `delivery:${params.deliveryId}`,
    result: 'in_progress',
    rejectCategory: null,
    detail: {
      status: 'waiting',
      ticket_id: params.ticketId,
      phase: params.phase,
      work_branch: params.workBranch,
      delivery_commit: params.deliveryCommit,
      expected_old: params.expectedOld,
      trigger_seq: params.triggerSeq,
      ...(params.reason !== undefined ? { reason: params.reason } : {}),
    },
  });
}

export function recordDeliveryFollowupFailed(
  db: DatabaseSync,
  params: {
    deliveryId: number;
    ticketId: number;
    phase: 'design' | 'build';
    stage: 'branch_update' | 'checks' | 'checks_interrupted';
    condition: string;
    expectedCommit?: Commit;
    observedCommit?: Commit | null;
    checkRunId?: number;
    at: IsoTime;
  },
): void {
  recordOperationLog(db, {
    at: params.at,
    callerKind: 'hub',
    callerRef: 'hub',
    operation: 'delivery_followup',
    target: `delivery:${params.deliveryId}`,
    result: 'rejected',
    rejectCategory: 'transient',
    detail: {
      status: 'failed',
      ticket_id: params.ticketId,
      phase: params.phase,
      stage: params.stage,
      condition: params.condition,
      ...(params.expectedCommit !== undefined ? { expected_commit: params.expectedCommit } : {}),
      ...(params.observedCommit !== undefined ? { observed_commit: params.observedCommit } : {}),
      ...(params.checkRunId !== undefined ? { check_run_id: params.checkRunId } : {}),
    },
  });
}

export function recordDeliveryFollowupCompleted(
  db: DatabaseSync,
  params: {
    deliveryId: number;
    ticketId: number;
    phase: 'design' | 'build';
    checkRunId?: number;
    at: IsoTime;
  },
): void {
  recordOperationLog(db, {
    at: params.at,
    callerKind: 'hub',
    callerRef: 'hub',
    operation: 'delivery_followup',
    target: `delivery:${params.deliveryId}`,
    result: 'accepted',
    rejectCategory: null,
    detail: {
      status: 'completed',
      ticket_id: params.ticketId,
      phase: params.phase,
      ...(params.checkRunId !== undefined ? { check_run_id: params.checkRunId } : {}),
    },
  });
}

export function recordDeliveryFollowupCancelled(
  db: DatabaseSync,
  params: {
    deliveryId: number;
    ticketId: number;
    phase: 'design' | 'build';
    reason: string;
    at: IsoTime;
  },
): void {
  recordOperationLog(db, {
    at: params.at,
    callerKind: 'hub',
    callerRef: 'hub',
    operation: 'delivery_followup',
    target: `delivery:${params.deliveryId}`,
    result: 'unchanged',
    rejectCategory: null,
    detail: {
      status: 'cancelled',
      ticket_id: params.ticketId,
      phase: params.phase,
      reason: params.reason,
    },
  });
}

function parseFollowupFromLogs(deliveryId: number, rows: readonly OperationLogRow[]): DeliveryFollowupState | null {
  if (rows.length === 0) return null;
  let initial: DeliveryFollowupInitial | null = null;
  let latestStatus: DeliveryFollowupStatus = 'waiting';
  let latestStage: string | undefined;
  let latestCondition: string | undefined;
  let latestAt: IsoTime | null = null;
  const firstRow = rows[0];
  const lastRow = rows[rows.length - 1];
  if (firstRow === undefined || lastRow === undefined) return null;

  for (const row of rows) {
    if (row.detail === null) continue;
    const d = JSON.parse(row.detail) as Record<string, unknown>;
    if (
      initial === null &&
      typeof d.ticket_id === 'number' &&
      (d.phase === 'design' || d.phase === 'build') &&
      typeof d.work_branch === 'string' &&
      typeof d.delivery_commit === 'string' &&
      typeof d.trigger_seq === 'number'
    ) {
      initial = {
        ticket_id: d.ticket_id,
        phase: d.phase,
        work_branch: d.work_branch,
        delivery_commit: d.delivery_commit as Commit,
        expected_old: typeof d.expected_old === 'string' ? (d.expected_old as Commit) : null,
        trigger_seq: d.trigger_seq,
      };
    }
    const st = d.status;
    if (st === 'waiting' || st === 'failed' || st === 'completed' || st === 'cancelled') {
      latestStatus = st;
      latestStage = typeof d.stage === 'string' ? d.stage : undefined;
      latestCondition = typeof d.condition === 'string' ? d.condition : undefined;
      latestAt = row.at;
    }
  }

  if (initial === null || latestAt === null) return null;
  return {
    deliveryId,
    initial,
    latestStatus,
    ...(latestStage !== undefined ? { latestStage } : {}),
    ...(latestCondition !== undefined ? { latestCondition } : {}),
    latestAt,
    firstLogId: firstRow.id,
    latestLogId: lastRow.id,
  };
}

export function getDeliveryFollowupState(db: DatabaseSync, deliveryId: number): DeliveryFollowupState | null {
  const rows = db
    .prepare("SELECT * FROM operation_log WHERE operation = 'delivery_followup' AND target = ? ORDER BY id ASC")
    .all(`delivery:${deliveryId}`)
    .map((r) => OperationLogRow.parse(r));
  return parseFollowupFromLogs(deliveryId, rows);
}

export function listWaitingDeliveryFollowups(db: DatabaseSync): DeliveryFollowupState[] {
  const rows = db
    .prepare(
      "SELECT * FROM operation_log WHERE operation = 'delivery_followup' AND target LIKE 'delivery:%' ORDER BY id ASC",
    )
    .all()
    .map((r) => OperationLogRow.parse(r));

  const byDelivery = new Map<number, OperationLogRow[]>();
  for (const row of rows) {
    if (row.target === null) continue;
    const id = Number(row.target.slice('delivery:'.length));
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    let list = byDelivery.get(id);
    if (list === undefined) {
      list = [];
      byDelivery.set(id, list);
    }
    list.push(row);
  }

  const waiting: DeliveryFollowupState[] = [];
  for (const [deliveryId, logs] of byDelivery.entries()) {
    const st = parseFollowupFromLogs(deliveryId, logs);
    if (st !== null && st.latestStatus === 'waiting') {
      waiting.push(st);
    }
  }
  waiting.sort((a, b) => a.latestLogId - b.latestLogId);
  return waiting;
}

// 設計の現在の番（戻り遷移 No.6/12 より後）で受理した最新の設計納品を引く（2.7 の 2）
export function findCurrentTurnDesignDelivery(db: DatabaseSync, ticketId: number): DeliveryRow | null {
  const rRow = db
    .prepare('SELECT MAX(seq) AS max_seq FROM transitions WHERE ticket_id = ? AND transition_no IN (6, 12)')
    .get(ticketId) as { max_seq: number | null };
  const rSeq = rRow.max_seq;

  const designDeliveries = db
    .prepare(
      "SELECT * FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'design' ORDER BY id DESC",
    )
    .all(ticketId)
    .map((r) => DeliveryRow.parse(r));

  for (const deliv of designDeliveries) {
    if (rSeq === null) {
      return deliv;
    }
    const followup = getDeliveryFollowupState(db, deliv.id);
    if (followup !== null) {
      if (followup.initial.trigger_seq >= rSeq) {
        return deliv;
      }
      continue;
    }
    const prepLog = db
      .prepare(
        "SELECT detail FROM operation_log WHERE operation = 'launch_prepare' AND target = ? ORDER BY id DESC LIMIT 1",
      )
      .get(`launch:${deliv.launch_id}`) as { detail: string | null } | undefined;
    if (prepLog !== undefined && prepLog.detail !== null) {
      const parsedDetail = JSON.parse(prepLog.detail) as { ticket_id?: number; transition_seq?: number };
      if (parsedDetail.ticket_id === ticketId && typeof parsedDetail.transition_seq === 'number') {
        if (parsedDetail.transition_seq >= rSeq) {
          return deliv;
        }
      }
    }
  }
  return null;
}

// 製造の現在の No.8 が指す納品を引く（2.7 の 2）
export function findCurrentTurnBuildDelivery(
  db: DatabaseSync,
  ticketId: number,
): { delivery: DeliveryRow; no8Seq: number } | null {
  const tr = db
    .prepare(
      'SELECT seq, evidence_kind, evidence_ref FROM transitions WHERE ticket_id = ? AND transition_no = 8 ORDER BY seq DESC LIMIT 1',
    )
    .get(ticketId) as { seq: number; evidence_kind: string | null; evidence_ref: string | null } | undefined;

  if (tr !== undefined && tr.evidence_kind === 'delivery' && tr.evidence_ref !== null) {
    const id = Number(tr.evidence_ref);
    if (Number.isSafeInteger(id) && id > 0) {
      const raw = db.prepare('SELECT * FROM deliveries WHERE id = ? AND ticket_id = ?').get(id, ticketId);
      if (raw !== undefined) {
        return { delivery: DeliveryRow.parse(raw), no8Seq: tr.seq };
      }
    }
  }
  // 証拠参照のない旧テスト等へのフォールバック
  const latestBuildRaw = db
    .prepare(
      "SELECT * FROM deliveries WHERE ticket_id = ? AND kind = 'deliverable' AND phase = 'build' ORDER BY id DESC LIMIT 1",
    )
    .get(ticketId);
  if (latestBuildRaw === undefined) return null;
  return { delivery: DeliveryRow.parse(latestBuildRaw), no8Seq: tr?.seq ?? 0 };
}

// 旧版の作業ブランチ更新失敗記録を照合する（2.7 の 8：対象チケットと現在の番の納品コミットで照合）
export function hasLegacyBranchUpdateFailure(db: DatabaseSync, ticketId: number, expectedCommit: Commit): boolean {
  const rows = db
    .prepare(
      "SELECT detail FROM operation_log WHERE operation = 'advance_work_branch' AND target = ? AND result = 'rejected' ORDER BY id DESC",
    )
    .all(`ticket:${ticketId}`) as Array<{ detail: string | null }>;
  for (const r of rows) {
    if (r.detail === null) continue;
    const d = JSON.parse(r.detail) as { expected_commit?: string };
    if (d.expected_commit === expectedCommit) {
      return true;
    }
  }
  return false;
}

// 納品に対応する有効な検査結果があるか（2.7 の 4・8：新版は delivery_id で結び、旧版は delivery_id IS NULL の同一コミットを許容）
export function hasValidCheckRunForDelivery(
  db: DatabaseSync,
  ticketId: number,
  deliveryId: number,
  targetCommit: Commit,
  isNewVersionDelivery: boolean,
): boolean {
  const row = isNewVersionDelivery
    ? db
        .prepare(
          `SELECT id FROM check_runs
           WHERE ticket_id = ? AND delivery_id = ? AND target_commit = ?
             AND ended_at IS NOT NULL AND all_required_ok IS NOT NULL
           ORDER BY id DESC LIMIT 1`,
        )
        .get(ticketId, deliveryId, targetCommit)
    : db
        .prepare(
          `SELECT id FROM check_runs
           WHERE ticket_id = ? AND delivery_id IS NULL AND target_commit = ?
             AND ended_at IS NOT NULL AND all_required_ok IS NOT NULL
           ORDER BY id DESC LIMIT 1`,
        )
        .get(ticketId, targetCommit);
  return row !== undefined;
}

// 新版の後処理について、今チケットが未完了の納品後処理を抱えているか（予約走査・起動確定直前の待機判定）
export function hasPendingOrFailedNewFollowupForTicket(db: DatabaseSync, ticketId: number): boolean {
  if (listTicketUnconfirmedCheckRuns(db, ticketId).length > 0) {
    return true;
  }
  const openCheck = db
    .prepare('SELECT 1 FROM check_runs WHERE ticket_id = ? AND ended_at IS NULL LIMIT 1')
    .get(ticketId);
  if (openCheck !== undefined) {
    return true;
  }
  const waiting = listWaitingDeliveryFollowups(db).some((w) => w.initial.ticket_id === ticketId);
  return waiting;
}

export type ResumeFollowupEvaluation =
  | { kind: 'ok'; retry: null }
  | {
      kind: 'ok';
      retry: {
        deliveryId: number;
        phase: 'design' | 'build';
        initial: DeliveryFollowupInitial;
        stage: string;
      };
    }
  | {
      kind: 'reject';
      condition: 'branch_update_unfinished' | 'checks_unfinished';
      message: string;
    };

// 再開の判子（No.22）および stamp-check における順12・13 の判定（2.6・2.7）
export function evaluateTicketFollowupForResume(
  db: DatabaseSync,
  config: HubConfig,
  ticket: TicketRow,
  inMemoryCheck: { isBranchUpdatePending(ticketId: number): boolean; isBranchUpdateFailed(ticketId: number): boolean },
): ResumeFollowupEvaluation {
  // 終了していない検査（旧版・新版とも）があれば拒否
  const openCheck = db
    .prepare('SELECT id FROM check_runs WHERE ticket_id = ? AND ended_at IS NULL ORDER BY id ASC LIMIT 1')
    .get(ticket.id) as { id: number } | undefined;
  if (openCheck !== undefined) {
    return {
      kind: 'reject',
      condition: 'checks_unfinished',
      message: `検査 #${openCheck.id} が終了していません`,
    };
  }

  // 新版の中断検査で終了確認が未了のものがあれば拒否（検査番号を示す）
  const unconfirmedRuns = listTicketUnconfirmedCheckRuns(db, ticket.id);
  if (unconfirmedRuns.length > 0) {
    const ids = unconfirmedRuns.map((r) => `#${r.id}`).join('、');
    return {
      kind: 'reject',
      condition: 'checks_unfinished',
      message: `中断した検査 ${ids} の終了確認が終わっていません。ハブ機で確かめてください`,
    };
  }

  if (inMemoryCheck.isBranchUpdatePending(ticket.id)) {
    return {
      kind: 'reject',
      condition: 'branch_update_unfinished',
      message: '作業ブランチの更新処理が進行中です',
    };
  }

  const projectRow = db.prepare('SELECT name FROM projects WHERE id = ?').get(ticket.project_id) as
    | { name: string }
    | undefined;
  const projectConfigured = projectRow !== undefined && config.projects.some((p) => p.name === projectRow.name);

  if (ticket.paused_from_state === 'designing') {
    const d = findCurrentTurnDesignDelivery(db, ticket.id);
    if (d === null) {
      if (inMemoryCheck.isBranchUpdateFailed(ticket.id)) {
        return {
          kind: 'reject',
          condition: 'branch_update_unfinished',
          message: '作業ブランチの更新が終わっていません',
        };
      }
      return { kind: 'ok', retry: null };
    }
    const followup = getDeliveryFollowupState(db, d.id);
    if (followup === null) {
      if (
        (d.delivery_commit !== null && hasLegacyBranchUpdateFailure(db, ticket.id, d.delivery_commit)) ||
        inMemoryCheck.isBranchUpdateFailed(ticket.id)
      ) {
        return {
          kind: 'reject',
          condition: 'branch_update_unfinished',
          message: '旧版の作業ブランチの更新が失敗したままです。取消しだけができます',
        };
      }
      return { kind: 'ok', retry: null };
    }
    if (followup.latestStatus === 'waiting' || followup.latestStatus === 'failed') {
      if (!projectConfigured || d.delivery_commit === null) {
        return {
          kind: 'reject',
          condition: 'branch_update_unfinished',
          message: '納品またはプロジェクト設定を確定できないため作業ブランチ更新を再開できません',
        };
      }
      return {
        kind: 'ok',
        retry: {
          deliveryId: d.id,
          phase: 'design',
          initial: followup.initial,
          stage: 'branch_update',
        },
      };
    }
    return { kind: 'ok', retry: null };
  }

  if (ticket.paused_from_state === 'accepting') {
    const currentBuild = findCurrentTurnBuildDelivery(db, ticket.id);
    if (currentBuild === null || currentBuild.delivery.delivery_commit === null) {
      return {
        kind: 'reject',
        condition: 'checks_unfinished',
        message: '検収対象の製造納品が見つかりません',
      };
    }
    const d = currentBuild.delivery;
    const targetCommit = currentBuild.delivery.delivery_commit;
    if (targetCommit === null) {
      return { kind: 'reject', condition: 'checks_unfinished', message: '製造納品コミットがありません' };
    }
    const followup = getDeliveryFollowupState(db, d.id);
    if (followup === null) {
      // 旧版（2.7 の 8）：失敗記録または有効な検査結果がなければ拒否を維持する
      if (hasLegacyBranchUpdateFailure(db, ticket.id, targetCommit) || inMemoryCheck.isBranchUpdateFailed(ticket.id)) {
        return {
          kind: 'reject',
          condition: 'branch_update_unfinished',
          message: '旧版の作業ブランチの更新が失敗したままです。取消しだけができます',
        };
      }
      if (!hasValidCheckRunForDelivery(db, ticket.id, d.id, targetCommit, false)) {
        return {
          kind: 'reject',
          condition: 'checks_unfinished',
          message: '旧版の検査結果が揃っていないため再開できません。取消しだけができます',
        };
      }
      return { kind: 'ok', retry: null };
    }

    const hasValidChecks = hasValidCheckRunForDelivery(db, ticket.id, d.id, targetCommit, true);
    if (followup.latestStatus === 'completed' && hasValidChecks) {
      return { kind: 'ok', retry: null };
    }
    if (followup.latestStatus === 'waiting' || followup.latestStatus === 'failed' || !hasValidChecks) {
      if (!projectConfigured) {
        return {
          kind: 'reject',
          condition: 'checks_unfinished',
          message: 'プロジェクト設定を確定できないため納品後処理を再開できません',
        };
      }
      if (followup.latestStatus === 'cancelled') {
        return {
          kind: 'reject',
          condition: 'checks_unfinished',
          message: '納品後処理が取り消されているため再開できません',
        };
      }
      return {
        kind: 'ok',
        retry: {
          deliveryId: d.id,
          phase: 'build',
          initial: followup.initial,
          stage: followup.latestStage ?? (hasValidChecks ? 'checks' : 'branch_update'),
        },
      };
    }
    return { kind: 'ok', retry: null };
  }

  if (inMemoryCheck.isBranchUpdateFailed(ticket.id)) {
    return {
      kind: 'reject',
      condition: 'branch_update_unfinished',
      message: '作業ブランチの更新が終わっていません',
    };
  }
  return { kind: 'ok', retry: null };
}
