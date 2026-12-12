import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { IsoTime, Sha256Hex } from '../contracts/common.ts';
import type { Phase, Role } from '../contracts/domain.ts';
import { AssigneeRow, LaunchRow, RosterRow, RosterSlotRow } from '../contracts/ledger-schema.ts';

export type RandomBytesFn = (size: number) => Buffer;

// 32バイト乱数の base64url トークンと SHA-256 ハッシュを生成する
export function generateTokenPair(rng: RandomBytesFn = randomBytes): { token: string; tokenHash: Sha256Hex } {
  const token = rng(32).toString('base64url');
  const tokenHash = hashToken(token);
  return { token, tokenHash };
}

export function hashToken(token: string): Sha256Hex {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

// 同じ長さの SHA-256 ハッシュをタイミング攻撃耐性ありで比較する
export function safeEqualSha256Hex(a: string, b: string): boolean {
  if (a.length !== 64 || b.length !== 64) {
    return false;
  }
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== 32 || bufB.length !== 32) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export interface OrchestratorCaller {
  kind: 'orchestrator';
  role: 'orchestrator';
  callerKind: 'orchestrator';
  callerRef: 'orchestrator';
  tokenHash: Sha256Hex;
}

export interface LaunchCaller {
  kind: 'launch';
  role: Phase;
  callerKind: 'launch';
  callerRef: string; // 起動行IDの10進文字列
  tokenHash: Sha256Hex;
  launch: LaunchRow;
  assignee: AssigneeRow;
  slot: RosterSlotRow;
  roster: RosterRow;
  ticketId: number;
  revoked: boolean;
  revokeReason: string | null;
}

export type AuthenticatedCaller = OrchestratorCaller | LaunchCaller;

// 起動行の期限判定を計画停止中に保留するかどうかの判定関数（2.5 の 4）
export type ShouldSuspendDeadlineFn = (launchId: number) => boolean;

// 起動行が現在有効か（期限・世代・明示失効・枠の有効性）を判定する
export function evaluateLaunchValidity(
  db: DatabaseSync,
  launch: LaunchRow,
  assignee: AssigneeRow,
  slot: RosterSlotRow,
  roster: RosterRow,
  now: IsoTime,
  shouldSuspendDeadline?: ShouldSuspendDeadlineFn,
): { valid: boolean; reason: string | null } {
  if (launch.revoked_at !== null) {
    return { valid: false, reason: launch.revoke_reason ?? 'revoked' };
  }
  if (!(shouldSuspendDeadline?.(launch.id) ?? false) && Date.parse(now) >= Date.parse(launch.deadline_at)) {
    return { valid: false, reason: 'expired' };
  }
  const maxGenRow = db
    .prepare('SELECT MAX(generation) AS max_gen FROM launches WHERE assignee_id = ?')
    .get(assignee.id) as { max_gen: number | null };
  if (maxGenRow.max_gen !== null && launch.generation < maxGenRow.max_gen) {
    return { valid: false, reason: 'superseded' };
  }
  if (assignee.released_at !== null) {
    return { valid: false, reason: 'assignee_released' };
  }

  // 最新編成の枠かどうかを確認する
  const latestRosterRaw = db
    .prepare('SELECT id FROM rosters WHERE ticket_id = ? ORDER BY version DESC LIMIT 1')
    .get(launch.ticket_id) as { id: number } | undefined;
  if (latestRosterRaw === undefined || latestRosterRaw.id !== roster.id) {
    return { valid: false, reason: 'roster_superseded' };
  }

  // 設計枠以外は承認記録が有効であることを確認する
  if (slot.phase !== 'design') {
    if (roster.approved_record_seq === null) {
      return { valid: false, reason: 'roster_unapproved' };
    }
    const rec = db
      .prepare('SELECT invalidated_at FROM approval_records WHERE seq = ?')
      .get(roster.approved_record_seq) as { invalidated_at: string | null } | undefined;
    if (rec === undefined || rec.invalidated_at !== null) {
      return { valid: false, reason: 'roster_approval_invalidated' };
    }
  }

  return { valid: true, reason: null };
}

// Bearer トークンを照合し、統括担当または起動行に束縛する
export function authenticateBearerToken(
  db: DatabaseSync,
  bearerToken: string | undefined,
  orchestratorTokenHash: Sha256Hex,
  now: IsoTime,
  shouldSuspendDeadline?: ShouldSuspendDeadlineFn,
): AuthenticatedCaller | null {
  if (bearerToken === undefined || bearerToken.length === 0) {
    return null;
  }
  const presentedHash = hashToken(bearerToken);

  if (safeEqualSha256Hex(presentedHash, orchestratorTokenHash)) {
    return {
      kind: 'orchestrator',
      role: 'orchestrator',
      callerKind: 'orchestrator',
      callerRef: 'orchestrator',
      tokenHash: orchestratorTokenHash,
    };
  }

  const rawLaunch = db.prepare('SELECT * FROM launches WHERE token_hash = ?').get(presentedHash);
  if (rawLaunch === undefined) {
    return null;
  }
  const launch = LaunchRow.parse(rawLaunch);
  if (!safeEqualSha256Hex(presentedHash, launch.token_hash)) {
    return null;
  }

  const assignee = AssigneeRow.parse(db.prepare('SELECT * FROM assignees WHERE id = ?').get(launch.assignee_id));
  const slot = RosterSlotRow.parse(db.prepare('SELECT * FROM roster_slots WHERE id = ?').get(launch.slot_id));
  const roster = RosterRow.parse(db.prepare('SELECT * FROM rosters WHERE id = ?').get(slot.roster_id));

  const validity = evaluateLaunchValidity(db, launch, assignee, slot, roster, now, shouldSuspendDeadline);

  return {
    kind: 'launch',
    role: slot.phase,
    callerKind: 'launch',
    callerRef: String(launch.id),
    tokenHash: launch.token_hash,
    launch,
    assignee,
    slot,
    roster,
    ticketId: launch.ticket_id,
    revoked: !validity.valid,
    revokeReason: validity.reason,
  };
}

export function isRoleAllowed(allowedRoles: readonly Role[], role: Role): boolean {
  return allowedRoles.includes(role);
}
