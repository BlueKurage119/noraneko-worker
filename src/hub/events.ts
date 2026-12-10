import type { DatabaseSync } from 'node:sqlite';
import type { HubConfig, IsoTime } from '../contracts/common.ts';
import { stateLabel } from '../contracts/domain.ts';
import { type CommitItem, setCommitHandler } from './commit-hooks.ts';
import { withImmediateTransaction } from './ledger.ts';
import { insertPost } from './state-machine.ts';

// 監督への通知（宛先 supervisor のハブ名義の通知の投稿）を足す。呼出し側のトランザクションの中で使う。
export function insertSupervisorNotice(
  db: DatabaseSync,
  params: { ticketId: number; summary: string; at: IsoTime },
): { postId: number; threadSeq: number } {
  return insertPost(db, {
    ticketId: params.ticketId,
    kind: 'notice',
    authorKind: 'hub',
    authorRef: 'hub',
    to: ['supervisor'],
    summary: params.summary,
    refs: [],
    at: params.at,
  });
}

interface PendingAttention {
  ticketId: number;
  workNo: string;
  toState: string;
  postId: number;
  deadlineMs: number;
}

export interface HubEventsDeps {
  db: DatabaseSync;
  config: HubConfig;
  now: () => IsoTime;
}

// 統括の待ちの状態と、出来事の合図と、監督への通知の後追いの判定を持つ（メモリだけ。2.1、2.2）
export class HubEvents {
  private readonly deps: HubEventsDeps;
  private lastWaitStartedAtMs: number | null = null;
  private deliveredUpToValue = 0;
  private postVersion = 0;
  private closed = false;
  private readonly pending: PendingAttention[] = [];
  private readonly waiters = new Set<() => void>();
  private readonly notifiedQuestions = new Set<number>();

  constructor(deps: HubEventsDeps) {
    this.deps = deps;
    setCommitHandler(deps.db, (items) => this.onCommitted(items));
  }

  get deliveredUpTo(): number {
    return this.deliveredUpToValue;
  }

  // 統括へ応答として返した最後の出来事の ID を記録する（最大値だけ残す）
  markDelivered(lastEventId: number): void {
    if (lastEventId > this.deliveredUpToValue) {
      this.deliveredUpToValue = lastEventId;
    }
  }

  // wait_for_event の呼出しを受け付けた時刻を記録する
  markWaitStarted(atMs: number): void {
    this.lastWaitStartedAtMs = atMs;
  }

  // 統括が待っているか。最後の受付から orchestrator_waiting_window_ms 以内なら待っている
  isOrchestratorWaiting(atMs: number = Date.parse(this.deps.now())): boolean {
    if (this.lastWaitStartedAtMs === null) return false;
    return atMs - this.lastWaitStartedAtMs <= this.deps.config.orchestrator_waiting_window_ms;
  }

  // 起こせない相手への質問として、監督へ通知済みの投稿（終了のときの二重の通知を避ける）
  markQuestionNotified(postId: number): void {
    this.notifiedQuestions.add(postId);
  }

  wasQuestionNotified(postId: number): boolean {
    return this.notifiedQuestions.has(postId);
  }

  get currentPostVersion(): number {
    return this.postVersion;
  }

  // 投稿が確定した合図か時間切れまで待つ。呼出しの前に読んだ版から進んでいれば、すぐ戻る
  waitForPost(sinceVersion: number, timeoutMs: number): Promise<void> {
    if (this.closed || this.postVersion !== sinceVersion) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(done);
    });
  }

  // 待っている呼出しをすべて起こす（ハブの停止のとき）
  close(): void {
    this.closed = true;
    for (const w of [...this.waiters]) {
      w();
    }
  }

  private onCommitted(items: readonly CommitItem[]): void {
    let anyPost = false;
    for (const item of items) {
      if (item.type === 'post') {
        anyPost = true;
      } else {
        this.onAttention(item);
      }
    }
    if (anyPost || items.length > 0) {
      this.postVersion += 1;
      for (const w of [...this.waiters]) {
        w();
      }
    }
  }

  // 判子待ち・一時停止へ移った。統括が待っているなら後追いの判定へ、待っていなければすぐ通知する
  private onAttention(item: Extract<CommitItem, { type: 'attention' }>): void {
    const atMs = Date.parse(item.at);
    if (this.isOrchestratorWaiting(atMs)) {
      this.pending.push({
        ticketId: item.ticketId,
        workNo: item.workNo,
        toState: item.toState,
        postId: item.postId,
        deadlineMs: atMs + this.deps.config.orchestrator_waiting_window_ms,
      });
      return;
    }
    this.notifySupervisor(item.ticketId, item.workNo, item.toState, item.postId);
  }

  // 期限が過ぎた保留を判定する。統括が受け取っていれば消し、受け取っていなければ監督へ通知する
  flushPending(atMs: number = Date.parse(this.deps.now())): void {
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const p = this.pending[i];
      if (p === undefined || p.deadlineMs > atMs) continue;
      this.pending.splice(i, 1);
      if (this.deliveredUpToValue >= p.postId) continue;
      this.notifySupervisor(p.ticketId, p.workNo, p.toState, p.postId);
    }
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  private notifySupervisor(ticketId: number, workNo: string, toState: string, postId: number): void {
    const label = stateLabel[toState as keyof typeof stateLabel] ?? toState;
    withImmediateTransaction(this.deps.db, () => {
      insertSupervisorNotice(this.deps.db, {
        ticketId,
        summary: `作業番号 ${workNo} が「${label}」になりました。統括が受け取っていないため監督へ知らせます（遷移の通知 #${postId}）`,
        at: this.deps.now(),
      });
    });
  }
}
