import type { DatabaseSync } from 'node:sqlite';
import type { IsoTime, WorkNo } from '../contracts/common.ts';
import type { TicketState } from '../contracts/domain.ts';

// トランザクションの確定の後に、ハブの中へ知らせる出来事（Issue 16）。
// 書込みの途中（トランザクションの中）で積み、確定した後にまとめて渡す。巻き戻したら捨てる。
export type CommitItem =
  | { type: 'post' }
  | {
      // 監督の手が要る状態への遷移（判子待ち・一時停止）。遷移の通知の投稿の ID を持つ
      type: 'attention';
      ticketId: number;
      workNo: WorkNo;
      toState: TicketState;
      postId: number;
      at: IsoTime;
    };

export type CommitHandler = (items: readonly CommitItem[]) => void;

const queues = new WeakMap<DatabaseSync, CommitItem[]>();
const handlers = new WeakMap<DatabaseSync, CommitHandler>();

export function enqueueCommitItem(db: DatabaseSync, item: CommitItem): void {
  const q = queues.get(db);
  if (q === undefined) {
    queues.set(db, [item]);
  } else {
    q.push(item);
  }
}

export function discardCommitItems(db: DatabaseSync): void {
  queues.delete(db);
}

export function setCommitHandler(db: DatabaseSync, handler: CommitHandler | null): void {
  if (handler === null) {
    handlers.delete(db);
  } else {
    handlers.set(db, handler);
  }
}

// 確定の後に呼ぶ。登録された処理があれば積んだ出来事を渡す。処理の失敗は呼出し元へ伝えない。
export function flushCommitItems(db: DatabaseSync): void {
  const items = queues.get(db);
  queues.delete(db);
  if (items === undefined || items.length === 0) return;
  const handler = handlers.get(db);
  if (handler === undefined) return;
  try {
    handler(items);
  } catch {
    // 出来事の通知に失敗しても、確定済みの書込みの結果は変えない
  }
}
