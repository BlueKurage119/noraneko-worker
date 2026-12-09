import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { LEDGER_DDL, USER_VERSION } from '../../src/contracts/ledger-schema.ts';

const EXPECTED_TABLES = [
  'projects',
  'tickets',
  'transitions',
  'rosters',
  'roster_slots',
  'assignees',
  'launches',
  'clones',
  'posts',
  'approval_requests',
  'open_questions',
  'approval_records',
  'deliveries',
  'check_runs',
  'check_items',
  'idempotency',
  'operation_log',
];

const EXPECTED_TRANSITIONS_COLS = [
  'seq',
  'ticket_id',
  'ticket_seq',
  'transition_no',
  'operation',
  'from_state',
  'to_state',
  'from_route',
  'to_route',
  'from_scope',
  'to_scope',
  'from_return_count',
  'to_return_count',
  'from_paused_json',
  'to_paused_json',
  'actor_kind',
  'actor_ref',
  'evidence_kind',
  'evidence_ref',
  'at',
];

const EXPECTED_APPROVAL_RECORDS_COLS = [
  'seq',
  'ticket_id',
  'project_id',
  'kind',
  'input_json',
  'shown_target_json',
  'config_version',
  'device',
  'at',
  'prev_hash',
  'hash',
  'invalidated_at',
  'invalidated_reason',
];

const createLedgerDb = (): DatabaseSync => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`PRAGMA user_version = ${USER_VERSION};`);
  for (const ddl of LEDGER_DDL) {
    db.exec(ddl);
  }
  return db;
};

describe('台帳スキーマの検証（A-9・A-10・A-11）', () => {
  it('A-9: LEDGER_DDL が SQLite で例外なく通り、17表が作られる', () => {
    const db = createLedgerDb();
    try {
      const versionRow = db.prepare('PRAGMA user_version;').get() as { user_version: number };
      assert.equal(versionRow.user_version, 1);

      const rows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';")
        .all() as { name: string }[];
      const tableNames = rows.map((r) => r.name).sort();
      assert.deepEqual(tableNames, [...EXPECTED_TABLES].sort());
    } finally {
      db.close();
    }
  });

  it('A-10: transitions（DT-04）と approval_records（DT-11）に全項目がある', () => {
    const db = createLedgerDb();
    try {
      const transitionsCols = (db.prepare('PRAGMA table_info(transitions);').all() as { name: string }[]).map(
        (r) => r.name,
      );
      assert.deepEqual(transitionsCols, EXPECTED_TRANSITIONS_COLS);

      const approvalRecordCols = (db.prepare('PRAGMA table_info(approval_records);').all() as { name: string }[]).map(
        (r) => r.name,
      );
      assert.deepEqual(approvalRecordCols, EXPECTED_APPROVAL_RECORDS_COLS);
    } finally {
      db.close();
    }
  });

  it('A-11: STRICT と CHECK 制約が不正な値を拒む', () => {
    const db = createLedgerDb();
    try {
      const now = '2026-12-09T03:04:05.678Z';
      db.prepare(
        `INSERT INTO projects (id, name, repo_path, default_base_branch, operation_mode, supervisor_git_name, supervisor_git_email, created_at)
         VALUES (1, 'demo', 'repos/demo', 'main', 'trial', 'Supervisor', 'sup@example.invalid', ?);`,
      ).run(now);

      // tickets.state に定義外の値を入れると CHECK 違反で例外になる
      assert.throws(() => {
        db.prepare(
          `INSERT INTO tickets (project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by, state, route, last_transition_seq, created_at, updated_at)
           VALUES (1, 1, 'NRK-0000011', 'req', '["ok"]', 'main', 'noraneko/NRK-0000011', 'orchestrator', 'invalid_state', 'normal', 1, ?, ?);`,
        ).run(now, now);
      });

      // approval_records.seq に文字列を入れると STRICT 型制約で例外になる
      assert.throws(() => {
        db.prepare(
          `INSERT INTO approval_records (seq, ticket_id, project_id, kind, input_json, shown_target_json, device, at, prev_hash, hash)
           VALUES ('not_integer', NULL, NULL, 'design_approval', '{}', '{}', 'ui-session:0011223344556677', ?, ?, ?);`,
        ).run(now, '0'.repeat(64), 'a'.repeat(64));
      });
    } finally {
      db.close();
    }
  });
});
