import { DatabaseSync } from 'node:sqlite';
import { DAMM_TABLE, type HubConfigProject, type IsoTime, WorkNo } from '../contracts/common.ts';
import {
  LEDGER_DDL,
  MIGRATION_V1_TO_V2_DDL,
  MIGRATION_V2_TO_V3_DDL,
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

// SQLite 台帳を開き、初期化または版照合・移行を行う
export function openLedger(
  dbPath: string,
  now: () => IsoTime = () => new Date().toISOString() as IsoTime,
): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL;');
    }

    const versionRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const currentVersion = versionRow?.user_version ?? 0;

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
      const reopened = (db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version;
      if (reopened !== USER_VERSION) {
        throw new Error(`台帳の初期化後の版が一致しません（期待=${USER_VERSION}, 実際=${reopened}）`);
      }
    } else if (currentVersion === 1 || currentVersion === 2) {
      // 版1・2から版3への移し替え（Issue 50 の 2.1）。1件の BEGIN IMMEDIATE で完結させる
      const migratedAt = now();
      db.exec('BEGIN IMMEDIATE;');
      try {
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

        db.exec(`PRAGMA user_version = ${USER_VERSION};`);
        db.exec('COMMIT;');
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }

      const reopened = (db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined)?.user_version;
      if (reopened !== USER_VERSION) {
        throw new Error(`台帳の移行後の版が一致しません（期待=${USER_VERSION}, 実際=${reopened}）`);
      }
      const postChain = verifyApprovalChain(db);
      if (!postChain.ok) {
        throw new Error(`移行後の承認連鎖検証に失敗しました（seq=${postChain.seq}, ${postChain.condition}）`);
      }
    } else if (currentVersion !== USER_VERSION) {
      throw new Error(`台帳の版が一致しません（期待=${USER_VERSION}, 実際=${currentVersion}）`);
    }

    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

// 既存の版3台帳だけを書込み用に開く（confirm-ended コマンド用。初期化や移行は行わない。2.6）
export function openExistingLedgerV3(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA journal_mode = WAL;');
    const versionRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const currentVersion = versionRow?.user_version ?? 0;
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
