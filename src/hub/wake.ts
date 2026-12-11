import type { DatabaseSync } from 'node:sqlite';
import type { HubConfig, IsoTime } from '../contracts/common.ts';
import { type Phase, type PostKind, phaseLabel, postKindLabel, stateLabel } from '../contracts/domain.ts';
import {
  AssigneeRow,
  PostRow,
  type RosterRow,
  type RosterSlotRow,
  type TicketRow,
  WakeRequestRow,
} from '../contracts/ledger-schema.ts';
import type { PostMessageTo } from '../contracts/mcp-tools.ts';
import type { HubEvents } from './events.ts';
import { insertSupervisorNotice } from './events.ts';
import type { LaunchReservation } from './jobs.ts';
import { getLatestRosterWithSlots } from './roster.ts';

// 担当を起こす仕事の計画（2.3、2.4）。投稿を記録したトランザクションの中で呼ぶ。

export interface WakeContext {
  db: DatabaseSync;
  config: HubConfig;
  now: () => IsoTime;
  events: HubEvents;
}

// チケットが作業できる状態か（一時停止・エスカレーション・範囲拡張待ち・終端でない）
export function isTicketWorkable(state: TicketRow['state']): boolean {
  return !(
    state === 'paused' ||
    state === 'escalated' ||
    state === 'awaiting_scope_extension' ||
    state === 'done' ||
    state === 'cancelled'
  );
}

// 相に合う状態（2.5.2 の表）
export const PHASE_STATES: Record<Phase, readonly string[]> = {
  design: ['opened', 'designing'],
  build: ['building'],
  accept: ['accepting'],
};

export function slotMaxGeneration(db: DatabaseSync, slotId: number): number {
  const row = db
    .prepare('SELECT COALESCE(MAX(generation), 0) AS max_gen FROM launches WHERE slot_id = ?')
    .get(slotId) as {
    max_gen: number;
  };
  return row.max_gen;
}

export function slotHasOpenLaunch(db: DatabaseSync, slotId: number): boolean {
  return db.prepare('SELECT 1 FROM launches WHERE slot_id = ? AND ended_at IS NULL LIMIT 1').get(slotId) !== undefined;
}

// 在任中の担当（DD-52）：解かれていない担当がいて、その枠に起動記録が1件以上ある
export function findTenureAssignee(db: DatabaseSync, slotId: number): AssigneeRow | null {
  const raw = db
    .prepare(
      `SELECT a.* FROM assignees a
       WHERE a.slot_id = ? AND a.released_at IS NULL
         AND EXISTS (SELECT 1 FROM launches l WHERE l.slot_id = a.slot_id)
       LIMIT 1`,
    )
    .get(slotId);
  return raw === undefined ? null : AssigneeRow.parse(raw);
}

// 回答のない質問（kind = 'question' で、reply_to_post_id がその質問を指す回答がまだないもの）
export function unansweredQuestions(db: DatabaseSync, ticketId: number): PostRow[] {
  return db
    .prepare(
      `SELECT q.* FROM posts q
       WHERE q.ticket_id = ? AND q.kind = 'question'
         AND NOT EXISTS (
           SELECT 1 FROM posts a
           WHERE a.ticket_id = q.ticket_id AND a.kind = 'answer' AND a.reply_to_post_id = q.id
         )
       ORDER BY q.id ASC`,
    )
    .all(ticketId)
    .map((r) => PostRow.parse(r));
}

export function unansweredQuestionsOfAssignee(db: DatabaseSync, ticketId: number, assigneeId: number): PostRow[] {
  return unansweredQuestions(db, ticketId).filter(
    (q) => q.author_kind === 'assignee' && q.author_ref === String(assigneeId),
  );
}

// その枠に「出すべき成果」があるか（2.6.1 の2〜4。1の種別は呼出し側で見る）
export function slotOwesDeliverable(
  db: DatabaseSync,
  ticket: TicketRow,
  slot: Pick<RosterSlotRow, 'id' | 'phase'>,
): boolean {
  if (!PHASE_STATES[slot.phase].includes(ticket.state)) return false;
  const arrived = db
    .prepare('SELECT MAX(at) AS at FROM transitions WHERE ticket_id = ? AND to_state = ?')
    .get(ticket.id, ticket.state) as { at: string | null };
  const kind = slot.phase === 'accept' ? 'verdict' : 'deliverable';
  const delivered = db
    .prepare(
      `SELECT 1 FROM deliveries d
       JOIN assignees a ON a.id = d.assignee_id
       WHERE d.ticket_id = ? AND a.slot_id = ? AND d.kind = ? AND (? IS NULL OR d.at >= ?)
       LIMIT 1`,
    )
    .get(ticket.id, slot.id, kind, arrived.at, arrived.at);
  if (delivered !== undefined) return false;
  const assignees = db.prepare('SELECT id FROM assignees WHERE slot_id = ?').all(slot.id) as Array<{ id: number }>;
  for (const a of assignees) {
    if (unansweredQuestionsOfAssignee(db, ticket.id, a.id).length > 0) return false;
  }
  return true;
}

// その枠が、今の状態の番ですでに納品・判定を受理されているか（Issue 28 の 2.4）。
// 再開（No.22）の後は「今の状態へ入った最新の遷移」が No.22 になるので、No.22 を除いて番を決める。
// 回答のない質問は見ない（監督の再開を、続けてよいという指令として扱う）。同じ時刻も含める（>=）
export function slotDeliveredInCurrentTurn(
  db: DatabaseSync,
  ticket: TicketRow,
  slot: Pick<RosterSlotRow, 'id' | 'phase'>,
): boolean {
  // No.22 を除いた、今の状態へ入った遷移のうち seq が最大のもの（at の最大ではなく、遷移の順で決める）
  const arrived = (db
    .prepare(
      'SELECT at FROM transitions WHERE ticket_id = ? AND to_state = ? AND transition_no <> 22 ORDER BY seq DESC LIMIT 1',
    )
    .get(ticket.id, ticket.state) as { at: string } | undefined) ?? { at: null };
  const kind = slot.phase === 'accept' ? 'verdict' : 'deliverable';
  const delivered = db
    .prepare(
      `SELECT 1 FROM deliveries d
       JOIN assignees a ON a.id = d.assignee_id
       WHERE d.ticket_id = ? AND a.slot_id = ? AND d.kind = ? AND (? IS NULL OR d.at >= ?)
       LIMIT 1`,
    )
    .get(ticket.id, slot.id, kind, arrived.at, arrived.at);
  return delivered !== undefined;
}

export function countRecentWakes(db: DatabaseSync, slotId: number, sinceIso: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM wake_requests
       WHERE slot_id = ? AND created_at >= ? AND status IN ('pending','reserved','launched')`,
    )
    .get(slotId, sinceIso) as { n: number };
  return row.n;
}

export function closeWakeRequests(
  db: DatabaseSync,
  ids: readonly number[],
  status: 'launched' | 'superseded',
  at: IsoTime,
  closeReason: string | null,
  launchId: number | null = null,
): void {
  const stmt = db.prepare(
    `UPDATE wake_requests
     SET status = ?, closed_at = ?, close_reason = ?, launch_id = ?
     WHERE id = ? AND status IN ('pending','reserved')`,
  );
  for (const id of ids) {
    stmt.run(status, at, closeReason, launchId, id);
  }
}

export function getWakeRequest(db: DatabaseSync, id: number): WakeRequestRow | null {
  const raw = db.prepare('SELECT * FROM wake_requests WHERE id = ?').get(id);
  return raw === undefined ? null : WakeRequestRow.parse(raw);
}

// 起動の予約（wake による）を作る。種別は、その枠に出すべき成果があれば work、なければ answer（2.5.1）
export function buildWakeReservation(
  db: DatabaseSync,
  ticket: TicketRow,
  roster: RosterRow,
  slot: RosterSlotRow,
  wakeRequestIds: number[],
): LaunchReservation {
  return {
    ticketId: ticket.id,
    workNo: ticket.work_no,
    phase: slot.phase,
    rosterVersion: roster.version,
    slotId: slot.id,
    expectedMaxGen: slotMaxGeneration(db, slot.id),
    triggerSeq: ticket.last_transition_seq,
    purpose: slotOwesDeliverable(db, ticket, slot) ? 'work' : 'answer',
    wakeRequestIds,
  };
}

export interface WakePostInfo {
  postId: number;
  threadSeq: number;
  kind: PostKind;
  to: readonly PostMessageTo[];
  authorKind: 'orchestrator' | 'assignee';
  // 投稿者が担当のときの、その担当の枠
  authorSlotId: number | null;
  replyToPostId: number | null;
}

const ROLE_PHASES: readonly Phase[] = ['design', 'build', 'accept'];

// 投稿を記録した後に、起こす相手を決め、台帳に仕事を書き、予約を返す（確定の後に呼出し側が積む）
export function planWake(ctx: WakeContext, ticket: TicketRow, post: WakePostInfo): LaunchReservation[] {
  const { db, config, events } = ctx;
  const at = ctx.now();
  const latest = getLatestRosterWithSlots(db, ticket.id);
  const reasons: string[] = [];
  const reservations: LaunchReservation[] = [];

  interface Target {
    slot: RosterSlotRow;
    cause: 'mention' | 'answer';
  }
  const targets = new Map<number, Target>();

  // 宛先付きの投稿（種類は問わない）
  for (const phase of ROLE_PHASES) {
    if (!post.to.includes(phase)) continue;
    const slot = latest?.slots.find((s) => s.phase === phase);
    if (slot === undefined) {
      reasons.push(`宛先 ${phaseLabel[phase]} の枠が編成にありません`);
      continue;
    }
    if (post.authorSlotId === slot.id) continue;
    targets.set(slot.id, { slot, cause: 'mention' });
  }

  // 質問への回答は、質問をした担当を起こす
  if (post.kind === 'answer' && post.replyToPostId !== null) {
    const qRaw = db.prepare('SELECT * FROM posts WHERE id = ?').get(post.replyToPostId);
    if (qRaw !== undefined) {
      const q = PostRow.parse(qRaw);
      if (q.author_kind === 'assignee' && /^[1-9]\d*$/.test(q.author_ref)) {
        const asg = db.prepare('SELECT * FROM assignees WHERE id = ?').get(Number(q.author_ref));
        const slot = asg === undefined ? undefined : latest?.slots.find((s) => s.id === AssigneeRow.parse(asg).slot_id);
        if (slot === undefined) {
          reasons.push('質問をした担当の枠が最新の編成にありません');
        } else if (post.authorSlotId !== slot.id) {
          targets.set(slot.id, { slot, cause: 'answer' });
        }
      }
    }
  }

  // 起こせない相手への質問（2.4.3）
  if (post.kind === 'question') {
    if (post.to.includes('supervisor')) {
      reasons.push('質問の宛先 監督 は担当ではないため、起こせません。監督の確認が要ります');
      events.markQuestionNotified(post.postId);
    }
    if (post.to.includes('orchestrator') && !events.isOrchestratorWaiting()) {
      reasons.push('質問の宛先 統括担当 が待っていないため、すぐには届きません。監督の確認が要ります');
      events.markQuestionNotified(post.postId);
    }
  }

  const workable = isTicketWorkable(ticket.state);
  const windowMs = config.wake_limit.window_minutes * 60_000;
  const sinceIso = new Date(Date.parse(at) - windowMs).toISOString();
  const insertRow = db.prepare(
    `INSERT INTO wake_requests (ticket_id, slot_id, cause, post_id, status, created_at, launch_id, closed_at, close_reason)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  );

  for (const { slot, cause } of targets.values()) {
    const label = phaseLabel[slot.phase];
    if (!workable) {
      insertRow.run(ticket.id, slot.id, cause, post.postId, 'undeliverable', at, at, 'ticket_not_workable');
      reasons.push(`チケットが「${stateLabel[ticket.state]}」のため、${label}の担当を起こせません`);
      continue;
    }
    if (latest === null || findTenureAssignee(db, slot.id) === null) {
      reasons.push(`宛先 ${label} には在任中の担当（起動記録のある担当）がいないため、起こせません`);
      continue;
    }
    if (countRecentWakes(db, slot.id, sinceIso) >= config.wake_limit.count) {
      insertRow.run(ticket.id, slot.id, cause, post.postId, 'rate_limited', at, at, 'wake_limit');
      reasons.push(
        `${label}の起動の回数が上限（${config.wake_limit.window_minutes}分あたり${config.wake_limit.count}回）に達したため起動しませんでした（きっかけ：投稿 #${post.threadSeq}、投稿者：${post.authorKind === 'orchestrator' ? '統括担当' : '担当'}）`,
      );
      continue;
    }
    const status = slotHasOpenLaunch(db, slot.id) ? 'pending' : 'reserved';
    const res = insertRow.run(ticket.id, slot.id, cause, post.postId, status, at, null, null);
    if (status === 'reserved') {
      reservations.push(buildWakeReservation(db, ticket, latest.roster, slot, [Number(res.lastInsertRowid)]));
    }
  }

  if (reasons.length > 0) {
    insertSupervisorNotice(db, {
      ticketId: ticket.id,
      summary: `作業番号 ${ticket.work_no}：${postKindLabel[post.kind]}の投稿 #${post.threadSeq} を担当へ届けられません。${reasons.join('。')}`,
      at,
    });
  }
  return reservations;
}

// 起動記録が終わった枠の、起動中に届いた仕事（pending）を取り出す（2.6.2 の1・5）
export function listPendingWakes(db: DatabaseSync, slotId: number): WakeRequestRow[] {
  return db
    .prepare("SELECT * FROM wake_requests WHERE slot_id = ? AND status = 'pending' ORDER BY id ASC")
    .all(slotId)
    .map((r) => WakeRequestRow.parse(r));
}
