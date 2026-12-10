import type { DatabaseSync } from 'node:sqlite';
import type { TicketRow } from '../contracts/ledger-schema.ts';

// ハブの起動のときに決める、凍結の判定の材料（メモリに持つ。Issue 28 の 2.7）
export interface FreezeInfo {
  // 起動のときの作業通番の最大値。これ以下の未完了チケットは再起動の前のもの
  readonly minAcceptTicketWorkSeq: number;
  // 起動のときの遷移の記録の seq の最大値。これより後の No.22 があれば、再開の判子で凍結から外れている
  readonly bootTransitionSeq: number;
}

// チケットが凍結中か（再起動の前の未完了チケットで、この起動の後に再開の判子で再開していないもの）
export function isTicketFrozen(db: DatabaseSync, ticket: TicketRow, freeze: FreezeInfo): boolean {
  if (ticket.state === 'done' || ticket.state === 'cancelled') return false;
  if (ticket.work_seq > freeze.minAcceptTicketWorkSeq) return false;
  const resumed = db
    .prepare('SELECT 1 FROM transitions WHERE ticket_id = ? AND transition_no = 22 AND seq > ? LIMIT 1')
    .get(ticket.id, freeze.bootTransitionSeq);
  return resumed === undefined;
}
