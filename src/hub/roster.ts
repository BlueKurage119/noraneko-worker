import type { DatabaseSync } from 'node:sqlite';
import type { HubConfigModelEntry, IndependenceResult, IndependenceViolation } from '../contracts/common.ts';
import type { CliKind, ModelVendor, Phase } from '../contracts/domain.ts';
import { RosterRow, RosterSlotRow } from '../contracts/ledger-schema.ts';

export function findModelEntry(
  modelTable: readonly HubConfigModelEntry[],
  cli: CliKind,
  model: string,
): HubConfigModelEntry | null {
  return modelTable.find((entry) => entry.cli === cli && entry.model === model) ?? null;
}

// 過去の全編成版における設計・製造枠と、実際に就いた担当のモデルベンダーを収集する
function collectPastVendors(
  db: DatabaseSync,
  ticketId: number,
  excludeRosterId?: number,
): Array<{ phase: 'design' | 'build'; modelVendor: ModelVendor }> {
  const result: Array<{ phase: 'design' | 'build'; modelVendor: ModelVendor }> = [];

  const pastSlots = db
    .prepare(
      `SELECT rs.phase, rs.model_vendor, r.id AS roster_id
       FROM roster_slots rs
       JOIN rosters r ON rs.roster_id = r.id
       WHERE r.ticket_id = ? AND rs.phase IN ('design', 'build')`,
    )
    .all(ticketId) as Array<{ phase: 'design' | 'build'; model_vendor: ModelVendor; roster_id: number }>;

  for (const s of pastSlots) {
    if (excludeRosterId !== undefined && s.roster_id === excludeRosterId) {
      continue;
    }
    result.push({ phase: s.phase, modelVendor: s.model_vendor });
  }

  // 実際に就いた担当（交代済みを含む。assignees が存在する枠）も確認する
  const pastAssignees = db
    .prepare(
      `SELECT rs.phase, rs.model_vendor, r.id AS roster_id
       FROM assignees a
       JOIN roster_slots rs ON a.slot_id = rs.id
       JOIN rosters r ON rs.roster_id = r.id
       WHERE r.ticket_id = ? AND rs.phase IN ('design', 'build')`,
    )
    .all(ticketId) as Array<{ phase: 'design' | 'build'; model_vendor: ModelVendor; roster_id: number }>;

  for (const a of pastAssignees) {
    if (excludeRosterId !== undefined && a.roster_id === excludeRosterId) {
      continue;
    }
    result.push({ phase: a.phase, modelVendor: a.model_vendor });
  }

  return result;
}

// 検収枠の独立性（BR-014・BR-032・BR-058）を判定する
// 現在の編成だけで判定できる独立性（BR-014：検収と設計、BR-032：検収と製造）。台帳に依らない純関数。
// 確認スクリプトの準備でも共用する（Issue 33）。BR-058（過去の編成との判定）は台帳が要るので含まない
export function evaluateStaticIndependence(vendorsByPhase: Record<Phase, ModelVendor>): IndependenceViolation[] {
  const acceptVendor = vendorsByPhase.accept;
  const violations: IndependenceViolation[] = [];
  if (acceptVendor === vendorsByPhase.design) {
    violations.push({ rule: 'BR-014', slot_phase: 'accept', conflicting_phase: 'design', model_vendor: acceptVendor });
  }
  if (acceptVendor === vendorsByPhase.build) {
    violations.push({ rule: 'BR-032', slot_phase: 'accept', conflicting_phase: 'build', model_vendor: acceptVendor });
  }
  return violations;
}

export function evaluateIndependence(
  db: DatabaseSync,
  params: {
    ticketId: number;
    vendorsByPhase: Record<Phase, ModelVendor>;
    excludeRosterId?: number;
  },
): IndependenceResult {
  const { ticketId, vendorsByPhase, excludeRosterId } = params;
  const acceptVendor = vendorsByPhase.accept;
  const violations: IndependenceViolation[] = [];
  const seen = new Set<string>();

  const addViolation = (v: IndependenceViolation) => {
    const key = `${v.rule}:${v.slot_phase}:${v.conflicting_phase}:${v.model_vendor}`;
    if (!seen.has(key)) {
      seen.add(key);
      violations.push(v);
    }
  };

  for (const v of evaluateStaticIndependence(vendorsByPhase)) {
    addViolation(v);
  }

  const pastVendors = collectPastVendors(db, ticketId, excludeRosterId);
  for (const past of pastVendors) {
    if (past.modelVendor === acceptVendor) {
      addViolation({
        rule: 'BR-058',
        slot_phase: 'accept',
        conflicting_phase: past.phase,
        model_vendor: acceptVendor,
      });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

// 最新編成とその3枠を取得する
export function getLatestRosterWithSlots(
  db: DatabaseSync,
  ticketId: number,
): { roster: RosterRow; slots: RosterSlotRow[] } | null {
  const rawRoster = db.prepare('SELECT * FROM rosters WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(ticketId);
  if (rawRoster === undefined) {
    return null;
  }
  const roster = RosterRow.parse(rawRoster);
  const rawSlots = db.prepare('SELECT * FROM roster_slots WHERE roster_id = ? ORDER BY id ASC').all(roster.id);
  const slots = rawSlots.map((s) => RosterSlotRow.parse(s));
  return { roster, slots };
}

// 編成承認が現在有効か（approved_record_seq が存在し、かつその承認記録が未失効か）を確認する
export function isRosterApprovalValid(db: DatabaseSync, roster: RosterRow): boolean {
  if (roster.approved_record_seq === null) {
    return false;
  }
  const rec = db.prepare('SELECT invalidated_at FROM approval_records WHERE seq = ?').get(roster.approved_record_seq) as
    | { invalidated_at: string | null }
    | undefined;
  return rec !== undefined && rec.invalidated_at === null;
}

// 既存編成行の独立性を現在の履歴で再判定する
export function reevaluateRosterIndependence(
  db: DatabaseSync,
  ticketId: number,
  rosterId: number,
  slots: readonly RosterSlotRow[],
): IndependenceResult {
  const map: Partial<Record<Phase, ModelVendor>> = {};
  for (const s of slots) {
    map[s.phase] = s.model_vendor;
  }
  if (!map.design || !map.build || !map.accept) {
    throw new Error(`編成 id=${rosterId} に3相の枠が揃っていません`);
  }
  return evaluateIndependence(db, {
    ticketId,
    vendorsByPhase: { design: map.design, build: map.build, accept: map.accept },
    excludeRosterId: rosterId,
  });
}
