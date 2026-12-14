import type { DatabaseSync } from 'node:sqlite';
import type { IsoTime, WorkNo } from '../contracts/common.ts';
import { type CloneHoldReason, CloneRow, TicketRow } from '../contracts/ledger-schema.ts';
import { verifyApprovalChain } from './chain.ts';
import { insertSupervisorNotice } from './events.ts';
import { recordOperationLog, withImmediateTransaction } from './ledger.ts';

// 作業クローンの破棄保留と、保留を解く記録（Issue 51 の 2.6・2.8）

export interface CloneHoldRef {
  id: number;
  seq: number;
}

function shellQuoteArg(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// 保留を解くコマンドの1行（値を埋めたもの。2.8）
export function formatDiscardCloneCommand(hubDir: string, holds: readonly CloneHoldRef[]): string {
  const holdArgs = holds.map((h) => `--hold ${h.id}:${h.seq}`).join(' ');
  return `node src/hub/main.ts discard-clone --hub-dir ${shellQuoteArg(hubDir)} ${holdArgs} --confirmed`;
}

const HOLD_REASON_TEXT: Record<CloneHoldReason, string> = {
  uncommitted: '未コミットの差分、又は未追跡のファイルがあります',
  status_unknown: '状態を確かめられませんでした',
  remove_failed: '消している途中で止まりました',
  create_unknown: '作成の結果が分かりません',
  legacy_terminal: '版4より前に終わったチケットのクローンです',
};

// 通知の理由の文。未コミットは、確かめられた差分・未追跡の値で言い分ける
function noticeReasonText(params: {
  reason: CloneHoldReason;
  dirtyTracked?: boolean | null | undefined;
  untracked?: boolean | null | undefined;
}): string {
  if (params.reason === 'uncommitted') {
    const state = (v: boolean | null | undefined): string => (v === true ? 'あり' : v === false ? 'なし' : '不明');
    if (params.dirtyTracked === true || params.untracked === true) {
      return `未コミットの差分、又は未追跡のファイルがあります（差分：${state(params.dirtyTracked)}、未追跡：${state(params.untracked)}）`;
    }
  }
  return HOLD_REASON_TEXT[params.reason];
}

export function holdReasonText(reason: CloneHoldReason): string {
  return HOLD_REASON_TEXT[reason];
}

// 破棄保留に入れる。入るたびに hold_seq を1増やし、解除の記録を空にする（2.6）。新しい hold_seq を返す
export function markCloneHold(
  db: DatabaseSync,
  cloneId: number,
  params: {
    reason: CloneHoldReason;
    dirtyTracked: boolean | null;
    untracked: boolean | null;
    at: IsoTime;
  },
): number {
  db.prepare(
    `UPDATE clones
     SET status = 'discard_hold',
         hold_seq = hold_seq + 1,
         hold_at = ?,
         hold_reason = ?,
         hold_dirty_tracked = ?,
         hold_untracked = ?,
         released_at = NULL,
         released_by_uid = NULL,
         released_hold_seq = NULL
     WHERE id = ?`,
  ).run(
    params.at,
    params.reason,
    params.dirtyTracked === null ? null : params.dirtyTracked ? 1 : 0,
    params.untracked === null ? null : params.untracked ? 1 : 0,
    cloneId,
  );
  const row = db.prepare('SELECT hold_seq FROM clones WHERE id = ?').get(cloneId) as { hold_seq: number };
  return row.hold_seq;
}

// 破棄保留の通知の文（監督宛て。2.8）。保留を解くコマンドの1行を値を埋めて入れる
export function buildHoldNoticeText(params: {
  workNo: WorkNo;
  location: string;
  reason: CloneHoldReason;
  hubDir: string;
  cloneId: number;
  holdSeq: number;
  // 確かめられた差分・未追跡の有無（分かる場合だけ理由の文に反映する）
  dirtyTracked?: boolean | null;
  untracked?: boolean | null;
}): string {
  const command = formatDiscardCloneCommand(params.hubDir, [{ id: params.cloneId, seq: params.holdSeq }]);
  return `作業番号 ${params.workNo}：作業クローン ${params.location} を破棄保留にしました（理由：${noticeReasonText(params)}）。ハブ機で、監督のユーザーで中身を読んで確かめてください。残す必要がなければ、次のコマンドで保留を解くと、ハブが次の走査で消します：${command}`;
}

export type ReleaseCloneHoldsResult =
  | { ok: true; alreadyReleased: boolean; released: Array<CloneHoldRef & { workNo: WorkNo }> }
  | {
      ok: false;
      condition: 'invalid_uid' | 'chain_corrupted' | 'hold_mismatch';
      message: string;
    };

// 監督が破棄保留を解く記録を確定する（2.8。discard-clone コマンドの本体）。
// 指定した --hold の組だけが対象。1組でも合わなければ全部を拒否して何も書かない
export function releaseCloneHolds(
  db: DatabaseSync,
  params: { holds: readonly CloneHoldRef[]; releasedByUid: number; now: IsoTime },
): ReleaseCloneHoldsResult {
  if (!Number.isSafeInteger(params.releasedByUid) || params.releasedByUid <= 0) {
    return { ok: false, condition: 'invalid_uid', message: `実行者の UID が不正です: ${params.releasedByUid}` };
  }
  return withImmediateTransaction(db, (): ReleaseCloneHoldsResult => {
    const chain = verifyApprovalChain(db);
    if (!chain.ok) {
      return {
        ok: false,
        condition: 'chain_corrupted',
        message: `承認連鎖の検証に失敗しました（seq=${chain.seq}, ${chain.condition}）`,
      };
    }

    interface Plan {
      ref: CloneHoldRef;
      clone: CloneRow;
      ticket: TicketRow;
      kind: 'release' | 'already';
    }
    const plans: Plan[] = [];
    const mismatches: string[] = [];
    const seen = new Set<string>();
    for (const ref of params.holds) {
      const key = `${ref.id}:${ref.seq}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const raw = db.prepare('SELECT * FROM clones WHERE id = ?').get(ref.id);
      if (raw === undefined) {
        mismatches.push(`${key}（番号 ${ref.id} の作業クローンはありません）`);
        continue;
      }
      const clone = CloneRow.parse(raw);
      const ticketRaw = db
        .prepare(
          `SELECT t.* FROM tickets t
           JOIN rosters r ON r.ticket_id = t.id
           JOIN roster_slots rs ON rs.roster_id = r.id
           WHERE rs.id = ?`,
        )
        .get(clone.slot_id);
      if (ticketRaw === undefined) {
        mismatches.push(`${key}（チケットが見つかりません）`);
        continue;
      }
      const ticket = TicketRow.parse(ticketRaw);
      // 同じ組の再送：解除済み、又はその後に破棄済みなら前の結果を返す
      if (clone.released_hold_seq === ref.seq) {
        plans.push({ ref, clone, ticket, kind: 'already' });
        continue;
      }
      if (clone.status !== 'discard_hold') {
        mismatches.push(`${key}（破棄保留ではありません。今の状態：${clone.status}）`);
        continue;
      }
      if (clone.hold_seq !== ref.seq) {
        mismatches.push(`${key}（保留の回が合いません。今の回：${clone.hold_seq}）`);
        continue;
      }
      if (clone.released_at !== null) {
        mismatches.push(`${key}（すでに解除済みです）`);
        continue;
      }
      if (ticket.state !== 'done' && ticket.state !== 'cancelled') {
        mismatches.push(`${key}（チケットが終了していません。今の状態：${ticket.state}）`);
        continue;
      }
      plans.push({ ref, clone, ticket, kind: 'release' });
    }
    if (mismatches.length > 0) {
      return {
        ok: false,
        condition: 'hold_mismatch',
        message: `保留の指定が今の台帳と合いません。何も書き込みませんでした：${mismatches.join('、')}`,
      };
    }

    const released: Array<CloneHoldRef & { workNo: WorkNo }> = [];
    let any = false;
    for (const plan of plans) {
      released.push({ ...plan.ref, workNo: plan.ticket.work_no });
      if (plan.kind === 'already') continue;
      any = true;
      db.prepare(
        `UPDATE clones SET released_at = ?, released_by_uid = ?, released_hold_seq = ?
         WHERE id = ? AND status = 'discard_hold' AND hold_seq = ? AND released_at IS NULL`,
      ).run(params.now, params.releasedByUid, plan.ref.seq, plan.ref.id, plan.ref.seq);
      recordOperationLog(db, {
        at: params.now,
        callerKind: 'ui',
        callerRef: `uid:${params.releasedByUid}`,
        operation: 'release_clone_hold',
        target: `clone:${plan.ref.id}`,
        result: 'accepted',
        rejectCategory: null,
        detail: { hold_seq: plan.ref.seq, hold_reason: plan.clone.hold_reason, ticket_id: plan.ticket.id },
      });
      insertSupervisorNotice(db, {
        ticketId: plan.ticket.id,
        summary: `作業番号 ${plan.ticket.work_no}：作業クローン（番号 ${plan.ref.id}）の保留を解きました。ハブが動いていれば次の走査で消します`,
        at: params.now,
      });
    }
    return { ok: true, alreadyReleased: !any, released };
  });
}

// 破棄保留の作業クローンの一覧（status の欄用。2.8）。チケットが終端のものだけ
export interface HeldCloneView {
  id: number;
  holdSeq: number;
  workNo: WorkNo;
  path: string;
  reason: CloneHoldReason;
  holdAt: IsoTime;
  released: boolean;
}

// 版3の台帳（clones に status の欄がない）では、保留の欄はまだ無い。そのときは null を返す（status が版3でも停止の情報を出せるように）
export function listHeldClones(db: DatabaseSync): HeldCloneView[] | null {
  const cols = db.prepare('PRAGMA table_info(clones)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'status')) {
    return null;
  }
  const rows = db
    .prepare(
      `SELECT c.id AS id, c.hold_seq AS hold_seq, t.work_no AS work_no, c.path AS path, c.hold_reason AS reason,
              c.hold_at AS hold_at, c.released_at AS released_at, c.released_hold_seq AS released_hold_seq
       FROM clones c
       JOIN roster_slots rs ON rs.id = c.slot_id
       JOIN rosters r ON r.id = rs.roster_id
       JOIN tickets t ON t.id = r.ticket_id
       WHERE c.status = 'discard_hold'
       ORDER BY c.id ASC`,
    )
    .all() as Array<{
    id: number;
    hold_seq: number;
    work_no: WorkNo;
    path: string;
    reason: CloneHoldReason;
    hold_at: IsoTime;
    released_at: IsoTime | null;
    released_hold_seq: number | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    holdSeq: r.hold_seq,
    workNo: r.work_no,
    path: r.path,
    reason: r.reason,
    holdAt: r.hold_at,
    released: r.released_at !== null && r.released_hold_seq === r.hold_seq,
  }));
}
