import type { DatabaseSync } from 'node:sqlite';
import type { IsoTime, WorkNo } from '../contracts/common.ts';
import { CheckRunRow, LaunchEndUnconfirmedRow, LaunchRow, TicketRow } from '../contracts/ledger-schema.ts';
import { verifyApprovalChain } from './chain.ts';
import { insertSupervisorNotice } from './events.ts';
import { recordOperationLog, withImmediateTransaction } from './ledger.ts';

// 同じ枠に終了未確認の起動が1件でもあるか（2.3）
export function hasSlotEndUnconfirmed(db: DatabaseSync, slotId: number): boolean {
  const row = db
    .prepare(
      `SELECT 1 FROM launch_end_unconfirmed leu
       JOIN launches l ON l.id = leu.launch_id
       WHERE l.slot_id = ? AND leu.confirmed_at IS NULL
       LIMIT 1`,
    )
    .get(slotId);
  return row !== undefined;
}

// チケットに紐づく終了未確認の起動一覧（旧編成表の枠も含む。2.3・2.6）
export function listTicketUnconfirmedLaunches(
  db: DatabaseSync,
  ticketId: number,
): Array<LaunchEndUnconfirmedRow & { slot_id: number }> {
  const rows = db
    .prepare(
      `SELECT leu.*, l.slot_id AS slot_id
       FROM launch_end_unconfirmed leu
       JOIN launches l ON l.id = leu.launch_id
       WHERE l.ticket_id = ? AND leu.confirmed_at IS NULL
       ORDER BY leu.launch_id ASC`,
    )
    .all(ticketId);
  return rows.map((raw) => {
    const { slot_id, ...rest } = raw as Record<string, unknown> & { slot_id: number };
    return { ...LaunchEndUnconfirmedRow.parse(rest), slot_id };
  });
}

// チケットに紐づく新版の中断検査で終了確認が未了のもの（2.6・2.7）
export function listTicketUnconfirmedCheckRuns(db: DatabaseSync, ticketId: number): CheckRunRow[] {
  const rows = db
    .prepare(
      `SELECT * FROM check_runs
       WHERE ticket_id = ? AND delivery_id IS NOT NULL AND interrupted_at IS NOT NULL AND end_confirmed_at IS NULL
       ORDER BY id ASC`,
    )
    .all(ticketId);
  return rows.map((r) => CheckRunRow.parse(r));
}

export type ConfirmEndedTarget = { kind: 'launch'; launchId: number } | { kind: 'check_run'; checkRunId: number };

export type ConfirmEndedResult =
  | {
      ok: true;
      alreadyConfirmed: boolean;
      target: ConfirmEndedTarget;
      confirmedAt: IsoTime;
      confirmedByUid: number;
      workNo: WorkNo;
    }
  | {
      ok: false;
      condition: 'invalid_uid' | 'chain_corrupted' | 'unknown_target' | 'still_running' | 'not_unconfirmed';
      message: string;
    };

// 監督によるプロセス終了確認を台帳に記録する内部関数（2.6 の confirm-ended が呼ぶ本体）
export function confirmProcessEnded(
  db: DatabaseSync,
  params: {
    target: ConfirmEndedTarget;
    confirmedByUid: number;
    now: IsoTime;
  },
): ConfirmEndedResult {
  if (!Number.isSafeInteger(params.confirmedByUid) || params.confirmedByUid <= 0) {
    return {
      ok: false,
      condition: 'invalid_uid',
      message: `確認者の UID が不正です: ${params.confirmedByUid}`,
    };
  }

  return withImmediateTransaction(db, () => {
    const chain = verifyApprovalChain(db);
    if (!chain.ok) {
      return {
        ok: false,
        condition: 'chain_corrupted',
        message: `承認連鎖の検証に失敗しました（seq=${chain.seq}, ${chain.condition}）`,
      };
    }

    if (params.target.kind === 'launch') {
      const launchId = params.target.launchId;
      if (!Number.isSafeInteger(launchId) || launchId <= 0) {
        return { ok: false, condition: 'unknown_target', message: `起動番号が不正です: ${launchId}` };
      }
      const rawLaunch = db.prepare('SELECT * FROM launches WHERE id = ?').get(launchId);
      if (rawLaunch === undefined) {
        return { ok: false, condition: 'unknown_target', message: `起動 #${launchId} が見つかりません` };
      }
      const launch = LaunchRow.parse(rawLaunch);
      if (launch.ended_at === null) {
        return {
          ok: false,
          condition: 'still_running',
          message: `起動 #${launchId} は台帳上でまだ終了していません`,
        };
      }
      const rawUnconf = db.prepare('SELECT * FROM launch_end_unconfirmed WHERE launch_id = ?').get(launchId);
      if (rawUnconf === undefined) {
        return {
          ok: false,
          condition: 'not_unconfirmed',
          message: `起動 #${launchId} は終了未確認の対象ではありません`,
        };
      }
      const unconf = LaunchEndUnconfirmedRow.parse(rawUnconf);
      const ticket = TicketRow.parse(db.prepare('SELECT * FROM tickets WHERE id = ?').get(launch.ticket_id));

      if (unconf.confirmed_at !== null && unconf.confirmed_by_uid !== null) {
        return {
          ok: true,
          alreadyConfirmed: true,
          target: params.target,
          confirmedAt: unconf.confirmed_at,
          confirmedByUid: unconf.confirmed_by_uid,
          workNo: ticket.work_no,
        };
      }

      db.prepare(
        'UPDATE launch_end_unconfirmed SET confirmed_at = ?, confirmed_by_uid = ? WHERE launch_id = ? AND confirmed_at IS NULL',
      ).run(params.now, params.confirmedByUid, launchId);

      recordOperationLog(db, {
        at: params.now,
        callerKind: 'ui',
        callerRef: `uid:${params.confirmedByUid}`,
        operation: 'confirm_process_ended',
        target: `launch:${launchId}`,
        result: 'accepted',
        rejectCategory: null,
        detail: {
          kind: 'launch',
          launch_id: launchId,
          reason: unconf.reason,
          confirmed_by_uid: params.confirmedByUid,
        },
      });

      insertSupervisorNotice(db, {
        ticketId: ticket.id,
        summary: `作業番号 ${ticket.work_no}：起動 #${launchId} のプロセス終了確認を記録しました（確認者 UID：${params.confirmedByUid}）`,
        at: params.now,
      });

      return {
        ok: true,
        alreadyConfirmed: false,
        target: params.target,
        confirmedAt: params.now,
        confirmedByUid: params.confirmedByUid,
        workNo: ticket.work_no,
      };
    }

    const checkRunId = params.target.checkRunId;
    if (!Number.isSafeInteger(checkRunId) || checkRunId <= 0) {
      return { ok: false, condition: 'unknown_target', message: `検査番号が不正です: ${checkRunId}` };
    }
    const rawRun = db.prepare('SELECT * FROM check_runs WHERE id = ?').get(checkRunId);
    if (rawRun === undefined) {
      return { ok: false, condition: 'unknown_target', message: `検査 #${checkRunId} が見つかりません` };
    }
    const run = CheckRunRow.parse(rawRun);
    if (run.ended_at === null) {
      return {
        ok: false,
        condition: 'still_running',
        message: `検査 #${checkRunId} は台帳上でまだ終了していません`,
      };
    }
    if (run.delivery_id === null || run.interrupted_at === null) {
      return {
        ok: false,
        condition: 'not_unconfirmed',
        message: `検査 #${checkRunId} は終了確認が必要な中断検査ではありません`,
      };
    }
    const ticket = TicketRow.parse(db.prepare('SELECT * FROM tickets WHERE id = ?').get(run.ticket_id));

    if (run.end_confirmed_at !== null && run.end_confirmed_by_uid !== null) {
      return {
        ok: true,
        alreadyConfirmed: true,
        target: params.target,
        confirmedAt: run.end_confirmed_at,
        confirmedByUid: run.end_confirmed_by_uid,
        workNo: ticket.work_no,
      };
    }

    db.prepare(
      'UPDATE check_runs SET end_confirmed_at = ?, end_confirmed_by_uid = ? WHERE id = ? AND end_confirmed_at IS NULL',
    ).run(params.now, params.confirmedByUid, checkRunId);

    recordOperationLog(db, {
      at: params.now,
      callerKind: 'ui',
      callerRef: `uid:${params.confirmedByUid}`,
      operation: 'confirm_process_ended',
      target: `check_run:${checkRunId}`,
      result: 'accepted',
      rejectCategory: null,
      detail: {
        kind: 'check_run',
        check_run_id: checkRunId,
        delivery_id: run.delivery_id,
        confirmed_by_uid: params.confirmedByUid,
      },
    });

    insertSupervisorNotice(db, {
      ticketId: ticket.id,
      summary: `作業番号 ${ticket.work_no}：検査 #${checkRunId} の終了確認を記録しました（確認者 UID：${params.confirmedByUid}）`,
      at: params.now,
    });

    return {
      ok: true,
      alreadyConfirmed: false,
      target: params.target,
      confirmedAt: params.now,
      confirmedByUid: params.confirmedByUid,
      workNo: ticket.work_no,
    };
  });
}
