import { DatabaseSync } from 'node:sqlite';
import { DAMM_TABLE, type HubConfigProject, type IsoTime, WorkNo } from '../contracts/common.ts';
import {
  LEDGER_DDL,
  MIGRATION_V1_TO_V2_DDL,
  MIGRATION_V2_TO_V3_DDL,
  MIGRATION_V3_TO_V4_COPY_SQL,
  MIGRATION_V3_TO_V4_CREATE_DDL,
  MIGRATION_V3_TO_V4_FINISH_DDL,
  ProjectRow,
  USER_VERSION,
} from '../contracts/ledger-schema.ts';
import type { RejectCategory } from '../contracts/rejection.ts';
import { verifyApprovalChain } from './chain.ts';
import { discardCommitItems, flushCommitItems } from './commit-hooks.ts';

export type IdempotencyCallerKind = 'orchestrator' | 'launch' | 'ui';
export type OpLogCallerKind = IdempotencyCallerKind | 'hub' | 'unknown';
export type OpLogResult = 'accepted' | 'rejected' | 'unchanged' | 'in_progress';

// Damm 法の検査数字を計算する
export function computeDammDigit(digits: string): number {
  let interim = 0;
  for (let i = 0; i < digits.length; i++) {
    const ch = digits.charCodeAt(i) - 48;
    if (ch < 0 || ch > 9) {
      throw new Error(`数字以外の文字が含まれています: ${digits}`);
    }
    const row = DAMM_TABLE[interim];
    if (row === undefined || row[ch] === undefined) {
      throw new Error('DAMM_TABLE の参照に失敗しました');
    }
    interim = row[ch];
  }
  return interim;
}

// 通番から作業番号 NRK-XXXXXXD を生成する（6桁以上にゼロ埋め）
export function formatWorkNo(workSeq: number): WorkNo {
  if (!Number.isSafeInteger(workSeq) || workSeq <= 0) {
    throw new Error(`不正な作業通番です: ${workSeq}`);
  }
  const padded = String(workSeq).padStart(6, '0');
  const digit = computeDammDigit(padded);
  return WorkNo.parse(`NRK-${padded}${digit}`);
}

// 作業番号の形式と Damm 検査数字を検証する
export function verifyWorkNo(workNo: string): workNo is WorkNo {
  const m = /^NRK-(\d{6,})(\d)$/.exec(workNo);
  if (!m || m[1] === undefined || m[2] === undefined) {
    return false;
  }
  const expected = computeDammDigit(m[1]);
  return Number(m[2]) === expected;
}

// 版4への移行の途中で呼ぶ口（試験で途中の失敗を起こすためのもの。本番では渡さない）
export interface LedgerMigrationHooks {
  // clones の行を新しい表へ写した直後（古い表を消す前）と、確定の前の検査が通った直後に呼ぶ。例外を投げると移行全体が戻る
  afterStep?: (step: 'v3_to_v4_copied' | 'checks_passed') => void;
}

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  return row?.user_version ?? 0;
}

// 旧版（1・2・3）の台帳を、1件の BEGIN IMMEDIATE で版4まで進める（Issue 51 の 2.2）。
// 版1は 1→2、版1・2は 2→3（Issue 50 の 2.1）、版1・2・3は 3→4 の処理を流す。
// 表の作り直しのため PRAGMA foreign_keys を BEGIN の前に OFF にし、確定又は戻しの後に ON に戻す。
// openLedger が呼ぶ（失敗の後の状態を確かめる試験のために公開している）
export function migrateLedgerToCurrent(
  db: DatabaseSync,
  currentVersion: 1 | 2 | 3,
  now: () => IsoTime,
  hooks: LedgerMigrationHooks | undefined,
): void {
  const migratedAt = now();
  db.exec('PRAGMA foreign_keys = OFF;');
  let migrationError: { readonly error: unknown } | null = null;
  try {
    db.exec('BEGIN IMMEDIATE;');
    try {
      if (currentVersion <= 2) {
        // 版1・2から版3への移し替え（Issue 50 の 2.1）
        if (currentVersion === 1) {
          for (const ddl of MIGRATION_V1_TO_V2_DDL) {
            db.exec(ddl);
          }
        }
        for (const ddl of MIGRATION_V2_TO_V3_DDL) {
          db.exec(ddl);
        }

        const chainCheck = verifyApprovalChain(db);
        if (!chainCheck.ok) {
          throw new Error(`移行中の承認連鎖検証に失敗しました（seq=${chainCheck.seq}, ${chainCheck.condition}）`);
        }

        // 証拠①②のどちらかに当たる旧起動を legacy_boot_close として1起動1行で登録する
        const migRes = db
          .prepare(
            `INSERT INTO launch_end_unconfirmed (
               launch_id, detected_at, reason, remaining_count, confirmed_at, confirmed_by_uid
             )
             SELECT l.id, ?, 'legacy_boot_close', NULL, NULL, NULL
             FROM launches l
             WHERE EXISTS (
               SELECT 1 FROM operation_log o
               WHERE o.caller_kind = 'hub'
                 AND o.operation = 'boot_close_launch'
                 AND o.result = 'accepted'
                 AND o.target = 'launch:' || l.id
             ) OR (
               l.revoke_reason = 'hub_restart'
               AND l.end_reason = 'killed'
               AND l.ended_at IS NOT NULL
               AND l.ended_at = l.revoked_at
             )`,
          )
          .run(migratedAt);

        const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
        if (fkViolations.length > 0) {
          throw new Error('移行後の外部キー検査に失敗しました');
        }

        recordOperationLog(db, {
          at: migratedAt,
          callerKind: 'hub',
          callerRef: 'hub',
          operation: 'ledger_v3_migration',
          target: null,
          result: 'accepted',
          rejectCategory: null,
          detail: {
            from_version: currentVersion,
            legacy_boot_close_count: Number(migRes.changes),
          },
        });
      }

      // 版3から版4への移し替え（Issue 51 の 2.2）：clones を1行1場所の表に作り直す。Git も起動係も呼ばない
      for (const ddl of MIGRATION_V3_TO_V4_CREATE_DDL) {
        db.exec(ddl);
      }
      db.prepare(MIGRATION_V3_TO_V4_COPY_SQL).run(migratedAt);
      // 元の行を1行も落とさないこと（指摘01）。件数と ID の集合が一致しなければ全体を戻す
      const copyDiff = db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM clones) AS old_count,
             (SELECT COUNT(*) FROM clones_v4) AS new_count,
             (SELECT COUNT(*) FROM clones c WHERE NOT EXISTS (SELECT 1 FROM clones_v4 n WHERE n.id = c.id)) AS missing`,
        )
        .get() as { old_count: number; new_count: number; missing: number };
      if (copyDiff.old_count !== copyDiff.new_count || copyDiff.missing !== 0) {
        throw new Error('移行で clones の行が一致しません（行が落ちました）');
      }
      hooks?.afterStep?.('v3_to_v4_copied');
      for (const ddl of MIGRATION_V3_TO_V4_FINISH_DDL) {
        db.exec(ddl);
      }
      const counts = db
        .prepare(
          `SELECT
             COALESCE(SUM(status = 'active'), 0) AS active_count,
             COALESCE(SUM(status = 'discard_hold' AND hold_reason = 'legacy_terminal'), 0) AS legacy_terminal_count,
             COALESCE(SUM(status = 'discarded'), 0) AS discarded_count
           FROM clones`,
        )
        .get() as { active_count: number; legacy_terminal_count: number; discarded_count: number };
      recordOperationLog(db, {
        at: migratedAt,
        callerKind: 'hub',
        callerRef: 'hub',
        operation: 'ledger_v4_migration',
        target: null,
        result: 'accepted',
        rejectCategory: null,
        detail: {
          from_version: currentVersion,
          active: Number(counts.active_count),
          legacy_terminal: Number(counts.legacy_terminal_count),
          discarded: Number(counts.discarded_count),
        },
      });

      // 確定の前の検査。通らなければ全体を戻す（外部キーの切替えが OFF の間も PRAGMA foreign_key_check は使える）
      const finalChain = verifyApprovalChain(db);
      if (!finalChain.ok) {
        throw new Error(`移行中の承認連鎖検証に失敗しました（seq=${finalChain.seq}, ${finalChain.condition}）`);
      }
      const finalFk = db.prepare('PRAGMA foreign_key_check').all();
      if (finalFk.length > 0) {
        throw new Error('移行後の外部キー検査に失敗しました');
      }
      hooks?.afterStep?.('checks_passed');

      db.exec(`PRAGMA user_version = ${USER_VERSION};`);
      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // 既にロールバック済みの場合などは無視する
      }
      throw err;
    }
  } catch (err) {
    migrationError = { error: err };
  }
  // 確定又は戻しの後に外部キーを ON に戻す。戻せなければ呼出し元が台帳を閉じて起動を止める
  db.exec('PRAGMA foreign_keys = ON;');
  const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined;
  if (fkRow?.foreign_keys !== 1) {
    throw new Error('外部キー制約を ON に戻せませんでした');
  }
  if (migrationError !== null) {
    throw migrationError.error;
  }

  const reopened = readUserVersion(db);
  if (reopened !== USER_VERSION) {
    throw new Error(`台帳の移行後の版が一致しません（期待=${USER_VERSION}, 実際=${reopened}）`);
  }
  const postChain = verifyApprovalChain(db);
  if (!postChain.ok) {
    throw new Error(`移行後の承認連鎖検証に失敗しました（seq=${postChain.seq}, ${postChain.condition}）`);
  }
}

// SQLite 台帳を開き、初期化または版照合・移行を行う
export function openLedger(
  dbPath: string,
  now: () => IsoTime = () => new Date().toISOString() as IsoTime,
  hooks?: LedgerMigrationHooks,
): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL;');
    }

    const currentVersion = readUserVersion(db);

    if (currentVersion === 0) {
      // 版0で表などが残っている場合は初期化済みでも破損とみなし起動を止める
      const existingObjects = db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").all();
      if (existingObjects.length > 0) {
        throw new Error('user_version が 0 ですが、既存のオブジェクトが残っているため起動を停止します');
      }
      db.exec('BEGIN IMMEDIATE;');
      try {
        for (const ddl of LEDGER_DDL) {
          db.exec(ddl);
        }
        const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
        if (fkViolations.length > 0) {
          throw new Error('初期化後の外部キー検査に失敗しました');
        }
        db.exec(`PRAGMA user_version = ${USER_VERSION};`);
        db.exec('COMMIT;');
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }
      const reopened = readUserVersion(db);
      if (reopened !== USER_VERSION) {
        throw new Error(`台帳の初期化後の版が一致しません（期待=${USER_VERSION}, 実際=${reopened}）`);
      }
    } else if (currentVersion === 1 || currentVersion === 2 || currentVersion === 3) {
      migrateLedgerToCurrent(db, currentVersion, now, hooks);
    } else if (currentVersion !== USER_VERSION) {
      throw new Error(`台帳の版が一致しません（期待=${USER_VERSION}, 実際=${currentVersion}）`);
    }

    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

// 今の版（USER_VERSION）の台帳だけを書込み用に開く（confirm-ended・discard-clone コマンド用。初期化や移行は行わない。
// Issue 50 の 2.6、Issue 51 の 2.8）
export function openExistingLedger(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA journal_mode = WAL;');
    const currentVersion = readUserVersion(db);
    if (currentVersion !== USER_VERSION) {
      throw new Error(
        `台帳の版が版${USER_VERSION}ではありません（実際=${currentVersion}）。先にハブを起動して初期化・移行してください`,
      );
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

// 既存の台帳を読取り専用で開く（status・stop コマンド用。2.6）
export function openLedgerReadOnly(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

// 書込みトランザクション（BEGIN IMMEDIATE）を安全に実行する
export function withImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    flushCommitItems(db);
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // 既にロールバック済みの場合などは無視する
    }
    discardCommitItems(db);
    throw err;
  }
}

// 設定上のプロジェクトを名前で追加・更新する（設定から外れた行は履歴として残す）
export function syncProjects(db: DatabaseSync, projects: readonly HubConfigProject[], now: IsoTime): void {
  withImmediateTransaction(db, () => {
    const selectStmt = db.prepare('SELECT * FROM projects WHERE name = ?');
    const insertStmt = db.prepare(
      `INSERT INTO projects (
        name, repo_path, default_base_branch, operation_mode,
        supervisor_git_name, supervisor_git_email, created_at
      ) VALUES (?, ?, ?, 'trial', ?, ?, ?)`,
    );
    const updateStmt = db.prepare(
      `UPDATE projects
       SET repo_path = ?, default_base_branch = ?,
           supervisor_git_name = ?, supervisor_git_email = ?
       WHERE id = ?`,
    );

    for (const p of projects) {
      const existing = selectStmt.get(p.name);
      if (existing === undefined) {
        insertStmt.run(p.name, p.repo_path, p.default_base_branch, p.supervisor_git.name, p.supervisor_git.email, now);
      } else {
        const row = ProjectRow.parse(existing);
        updateStmt.run(p.repo_path, p.default_base_branch, p.supervisor_git.name, p.supervisor_git.email, row.id);
      }
    }
  });
}

export interface OperationLogEntry {
  at: IsoTime;
  callerKind: OpLogCallerKind;
  callerRef: string;
  operation: string;
  target: string | null;
  result: OpLogResult;
  rejectCategory: RejectCategory | null;
  detail: Record<string, unknown> | null;
}

// DT-22 操作記録へ1行追記する
export function recordOperationLog(db: DatabaseSync, entry: OperationLogEntry): number {
  const detailStr = entry.detail === null ? null : JSON.stringify(entry.detail);
  const res = db
    .prepare(
      `INSERT INTO operation_log (
        at, caller_kind, caller_ref, operation, target, result, reject_category, detail
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      entry.at,
      entry.callerKind,
      entry.callerRef,
      entry.operation,
      entry.target,
      entry.result,
      entry.rejectCategory,
      detailStr,
    );
  return Number(res.lastInsertRowid);
}

export interface IdempotencyRecord {
  caller_kind: IdempotencyCallerKind;
  caller_ref: string;
  idem_key: string;
  operation: string;
  content_digest: string;
  status: 'in_progress' | 'accepted' | 'rejected' | 'unchanged' | 'retryable';
  response_json: string | null;
  created_at: IsoTime;
  finished_at: IsoTime | null;
}

export type BeginIdempotencyResult =
  | { kind: 'acquired' }
  | { kind: 'conflict' }
  | { kind: 'in_progress' }
  | { kind: 'cached'; status: 'accepted' | 'rejected' | 'unchanged'; responseJson: string };

// DT-20 の冪等キーを確認・確保する（トランザクション内で呼ぶ）
export function beginIdempotency(
  db: DatabaseSync,
  params: {
    callerKind: IdempotencyCallerKind;
    callerRef: string;
    idemKey: string;
    operation: string;
    contentDigest: string;
    now: IsoTime;
  },
): BeginIdempotencyResult {
  const existing = db
    .prepare('SELECT * FROM idempotency WHERE caller_kind = ? AND caller_ref = ? AND idem_key = ?')
    .get(params.callerKind, params.callerRef, params.idemKey) as IdempotencyRecord | undefined;

  if (existing === undefined) {
    db.prepare(
      `INSERT INTO idempotency (
        caller_kind, caller_ref, idem_key, operation, content_digest, status, response_json, created_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, 'in_progress', NULL, ?, NULL)`,
    ).run(params.callerKind, params.callerRef, params.idemKey, params.operation, params.contentDigest, params.now);
    return { kind: 'acquired' };
  }

  if (existing.operation !== params.operation || existing.content_digest !== params.contentDigest) {
    return { kind: 'conflict' };
  }

  if (existing.status === 'in_progress') {
    return { kind: 'in_progress' };
  }

  if (existing.status === 'retryable') {
    db.prepare(
      `UPDATE idempotency
       SET status = 'in_progress', response_json = NULL, finished_at = NULL
       WHERE caller_kind = ? AND caller_ref = ? AND idem_key = ? AND status = 'retryable'`,
    ).run(params.callerKind, params.callerRef, params.idemKey);
    return { kind: 'acquired' };
  }

  if (existing.response_json === null) {
    throw new Error('確定済みの冪等キーに応答 JSON が保存されていません');
  }
  return {
    kind: 'cached',
    status: existing.status,
    responseJson: existing.response_json,
  };
}

// DT-20 の冪等キーを確定または再試行可能として保存する
export function finishIdempotency(
  db: DatabaseSync,
  params: {
    callerKind: IdempotencyCallerKind;
    callerRef: string;
    idemKey: string;
    status: 'accepted' | 'rejected' | 'unchanged' | 'retryable';
    responseJson: string;
    now: IsoTime;
  },
): void {
  db.prepare(
    `UPDATE idempotency
     SET status = ?, response_json = ?, finished_at = ?
     WHERE caller_kind = ? AND caller_ref = ? AND idem_key = ?`,
  ).run(params.status, params.responseJson, params.now, params.callerKind, params.callerRef, params.idemKey);
}

// 失効識別子からの照会用（新規確保・retryable の再実行は行わない）
export function lookupIdempotencyForRevoked(
  db: DatabaseSync,
  params: {
    callerKind: IdempotencyCallerKind;
    callerRef: string;
    idemKey: string;
    operation: string;
    contentDigest: string;
  },
):
  | { kind: 'cached'; responseJson: string }
  | { kind: 'in_progress' }
  | { kind: 'conflict' }
  | { kind: 'not_found_or_retryable' } {
  const existing = db
    .prepare('SELECT * FROM idempotency WHERE caller_kind = ? AND caller_ref = ? AND idem_key = ?')
    .get(params.callerKind, params.callerRef, params.idemKey) as IdempotencyRecord | undefined;

  if (existing === undefined) {
    return { kind: 'not_found_or_retryable' };
  }
  if (existing.operation !== params.operation || existing.content_digest !== params.contentDigest) {
    return { kind: 'conflict' };
  }
  if (existing.status === 'in_progress') {
    return { kind: 'in_progress' };
  }
  if (existing.status === 'retryable') {
    return { kind: 'not_found_or_retryable' };
  }
  if (existing.response_json === null) {
    return { kind: 'not_found_or_retryable' };
  }
  return { kind: 'cached', responseJson: existing.response_json };
}
