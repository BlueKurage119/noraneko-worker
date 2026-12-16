import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  AssigneeRow,
  CheckItemRow,
  CheckRunRow,
  CloneRow,
  LaunchRow,
  LEDGER_DDL,
  OpenQuestionRow,
  RosterRow,
  RosterSlotRow,
  USER_VERSION,
} from '../../src/contracts/ledger-schema.ts';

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
  'wake_requests',
  'launch_reservations',
  'launch_end_unconfirmed',
  'hub_runs',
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
  it('A-9: LEDGER_DDL が SQLite で例外なく通り、21表が作られる', () => {
    const db = createLedgerDb();
    try {
      const versionRow = db.prepare('PRAGMA user_version;').get() as { user_version: number };
      assert.equal(versionRow.user_version, USER_VERSION);

      const rows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';")
        .all() as { name: string }[];
      const tableNames = rows.map((r) => r.name).sort();
      assert.deepEqual(tableNames, [...EXPECTED_TABLES].sort());
    } finally {
      db.close();
    }
  });

  it('C-06: clones（DT-08 版4）に2.2 の全列があり、CloneRow が行を検証する', () => {
    const db = createLedgerDb();
    try {
      const cols = (db.prepare('PRAGMA table_info(clones);').all() as { name: string }[]).map((r) => r.name);
      assert.deepEqual(cols, [
        'id',
        'slot_id',
        'generation',
        'path',
        'owner_user',
        'base_commit',
        'status',
        'requested_at',
        'created_at',
        'superseded_at',
        'rebuilt_at',
        'rebuild_count',
        'hold_seq',
        'hold_at',
        'hold_reason',
        'hold_dirty_tracked',
        'hold_untracked',
        'released_at',
        'released_by_uid',
        'released_hold_seq',
        'discarded_at',
      ]);
      const base = {
        id: 1,
        slot_id: 1,
        generation: 1,
        path: '/c/1',
        owner_user: 'w',
        base_commit: 'a'.repeat(40),
        status: 'active',
        requested_at: '2026-12-09T00:00:00.000Z',
        created_at: '2026-12-09T00:00:00.000Z',
        superseded_at: null,
        rebuilt_at: null,
        rebuild_count: 0,
        hold_seq: 0,
        hold_at: null,
        hold_reason: null,
        hold_dirty_tracked: null,
        hold_untracked: null,
        released_at: null,
        released_by_uid: null,
        released_hold_seq: null,
        discarded_at: null,
      };
      CloneRow.parse(base);
      assert.throws(() => CloneRow.parse({ ...base, status: 'discard_hold' }));
      assert.throws(() => CloneRow.parse({ ...base, status: 'discarded' }));
      assert.throws(() => CloneRow.parse({ ...base, released_at: '2026-12-09T00:00:00.000Z' }));
      assert.throws(() => CloneRow.parse({ ...base, status: 'gone' }));
      assert.throws(() => CloneRow.parse({ ...base, hold_reason: 'other' }));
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

      // operation_log.reject_category に定義外の値を入れると CHECK 制約で例外になり、NULL と正当な値は通る
      assert.throws(() => {
        db.prepare(
          `INSERT INTO operation_log (at, caller_kind, caller_ref, operation, result, reject_category)
           VALUES (?, 'hub', 'hub', 'launch', 'rejected', 'unknown_category');`,
        ).run(now);
      });
      db.prepare(
        `INSERT INTO operation_log (at, caller_kind, caller_ref, operation, result, reject_category)
         VALUES (?, 'hub', 'hub', 'launch', 'accepted', NULL);`,
      ).run(now);
      db.prepare(
        `INSERT INTO operation_log (at, caller_kind, caller_ref, operation, result, reject_category)
         VALUES (?, 'hub', 'hub', 'launch', 'rejected', 'precondition');`,
      ).run(now);
    } finally {
      db.close();
    }
  });

  it('A-11: 真偽値の全8列が CHECK (列 IN (0, 1)) で 2 や -1 を拒み、0・1（および NULL 可列の NULL）を通す', () => {
    const db = createLedgerDb();
    try {
      const now = '2026-12-09T03:04:05.678Z';
      const commit = '0123456789abcdef0123456789abcdef01234567';

      db.prepare(
        `INSERT INTO projects (id, name, repo_path, default_base_branch, operation_mode, supervisor_git_name, supervisor_git_email, created_at)
         VALUES (1, 'demo', 'repos/demo', 'main', 'trial', 'Supervisor', 'sup@example.invalid', ?);`,
      ).run(now);
      db.prepare(
        `INSERT INTO tickets (id, project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by, state, route, last_transition_seq, created_at, updated_at)
         VALUES (1, 1, 1, 'NRK-0000011', 'req', '["ok"]', 'main', 'noraneko/NRK-0000011', 'orchestrator', 'opened', 'normal', 1, ?, ?);`,
      ).run(now, now);

      // 1. rosters.independence_ok
      for (const bad of [2, -1]) {
        assert.throws(() => {
          db.prepare(
            `INSERT INTO rosters (ticket_id, version, proposed_by, independence_ok, independence_detail_json, created_at)
             VALUES (1, 1, 'orchestrator', ?, '{}', ?);`,
          ).run(bad, now);
        });
      }
      db.prepare(
        `INSERT INTO rosters (id, ticket_id, version, proposed_by, independence_ok, independence_detail_json, created_at)
         VALUES (1, 1, 1, 'orchestrator', 1, '{}', ?);`,
      ).run(now);

      // 2. roster_slots.in_table
      for (const bad of [2, -1]) {
        assert.throws(() => {
          db.prepare(
            `INSERT INTO roster_slots (roster_id, phase, is_lead, vendor, cli, model, model_vendor, in_table)
             VALUES (1, 'design', 1, 'anthropic', 'claude', 'claude-opus', 'anthropic', ?);`,
          ).run(bad);
        });
      }
      db.prepare(
        `INSERT INTO roster_slots (id, roster_id, phase, is_lead, vendor, cli, model, model_vendor, in_table)
         VALUES (1, 1, 'design', 1, 'anthropic', 'claude', 'claude-opus', 'anthropic', 1);`,
      ).run();

      // 3. assignees.available
      for (const bad of [2, -1]) {
        assert.throws(() => {
          db.prepare(
            `INSERT INTO assignees (slot_id, vendor, model, available, git_author_name, git_author_email, assigned_at)
             VALUES (1, 'anthropic', 'claude-opus', ?, 'Worker', 'worker@example.invalid', ?);`,
          ).run(bad, now);
        });
      }
      db.prepare(
        `INSERT INTO assignees (id, slot_id, vendor, model, available, git_author_name, git_author_email, assigned_at)
         VALUES (1, 1, 'anthropic', 'claude-opus', 0, 'Worker', 'worker@example.invalid', ?);`,
      ).run(now);

      // 4. open_questions.free_text_allowed
      db.prepare(
        `INSERT INTO approval_requests (id, ticket_id, design_commit, design_doc_path, key_points, deferred_points, created_by, created_at)
         VALUES (1, 1, ?, 'docs/design/sample.md', '要点', 'なし', 'orchestrator', ?);`,
      ).run(commit, now);
      for (const bad of [2, -1]) {
        assert.throws(() => {
          db.prepare(
            `INSERT INTO open_questions (request_id, question_no, question, options_json, free_text_allowed)
             VALUES (1, 'Q-1', '質問', '[]', ?);`,
          ).run(bad);
        });
      }
      db.prepare(
        `INSERT INTO open_questions (id, request_id, question_no, question, options_json, free_text_allowed)
         VALUES (1, 1, 'Q-1', '質問', '[]', 1);`,
      ).run();

      // 5. check_runs.all_required_ok（NULL、0、1 は通り、2 と -1 は拒む）
      for (const bad of [2, -1]) {
        assert.throws(() => {
          db.prepare(
            `INSERT INTO check_runs (ticket_id, target_commit, os_user, all_required_ok, started_at)
             VALUES (1, ?, 'noraneko-worker', ?, ?);`,
          ).run(commit, bad, now);
        });
      }
      db.prepare(
        `INSERT INTO check_runs (id, ticket_id, target_commit, os_user, all_required_ok, started_at)
         VALUES (1, 1, ?, 'noraneko-worker', NULL, ?);`,
      ).run(commit, now);
      db.prepare(
        `INSERT INTO check_runs (id, ticket_id, target_commit, os_user, all_required_ok, started_at)
         VALUES (2, 1, ?, 'noraneko-worker', 0, ?);`,
      ).run(commit, now);
      db.prepare(
        `INSERT INTO check_runs (id, ticket_id, target_commit, os_user, all_required_ok, started_at)
         VALUES (3, 1, ?, 'noraneko-worker', 1, ?);`,
      ).run(commit, now);

      // 6〜8. check_items.required・ok・output_truncated
      const invalidCheckItems: readonly [number, number, number][] = [
        [2, 1, 0],
        [1, 2, 0],
        [1, 1, 2],
        [-1, 0, 0],
      ];
      for (const [required, ok, truncated] of invalidCheckItems) {
        assert.throws(() => {
          db.prepare(
            `INSERT INTO check_items (run_id, idx, name, required, ok, exit_code, duration_ms, log_path, output_truncated)
             VALUES (1, 0, 'check', ?, ?, 0, 100, 'logs/checks/1.log', ?);`,
          ).run(required, ok, truncated);
        });
      }
      db.prepare(
        `INSERT INTO check_items (run_id, idx, name, required, ok, exit_code, duration_ms, log_path, output_truncated)
         VALUES (1, 0, 'check', 1, 0, 1, 100, 'logs/checks/1.log', 0);`,
      ).run();

      // zod の行スキーマも真偽値の列を 0・1 のみに制限する
      const validRoster = {
        id: 1,
        ticket_id: 1,
        version: 1,
        proposed_by: 'orchestrator',
        independence_ok: 1,
        independence_detail_json: '{}',
        approved_record_seq: null,
        created_at: now,
      };
      RosterRow.parse(validRoster);
      assert.throws(() => RosterRow.parse({ ...validRoster, independence_ok: 2 }));

      const validSlot = {
        id: 1,
        roster_id: 1,
        phase: 'design',
        is_lead: 1,
        vendor: 'anthropic',
        cli: 'claude',
        model: 'claude-opus',
        model_vendor: 'anthropic',
        in_table: 1,
        same_vendor_exception: 0,
      };
      RosterSlotRow.parse(validSlot);
      assert.throws(() => RosterSlotRow.parse({ ...validSlot, in_table: 2 }));

      const validAssignee = {
        id: 1,
        slot_id: 1,
        vendor: 'anthropic',
        model: 'claude-opus',
        display_name: null,
        tags_json: '[]',
        available: 1,
        git_author_name: 'Worker',
        git_author_email: 'worker@example.invalid',
        assigned_at: now,
        released_at: null,
        release_reason: null,
        claimed_at: null,
        claimed_launch_id: null,
      };
      AssigneeRow.parse(validAssignee);
      assert.throws(() => AssigneeRow.parse({ ...validAssignee, available: 2 }));
      assert.throws(() => AssigneeRow.parse({ ...validAssignee, vendor: 'unknown_vendor' }));

      // assignees.vendor・launches.cli の CHECK 制約も不正な値を拒む
      assert.throws(() => {
        db.prepare(
          `INSERT INTO assignees (slot_id, vendor, model, available, git_author_name, git_author_email, assigned_at)
           VALUES (1, 'unknown_vendor', 'claude-opus', 1, 'Worker', 'worker@example.invalid', ?);`,
        ).run(now);
      });
      db.prepare(
        `INSERT INTO clones (id, slot_id, path, owner_user, base_commit, status, requested_at, created_at)
         VALUES (1, 1, 'work/clones/1', 'noraneko-worker', ?, 'active', ?, ?);`,
      ).run(commit, now, now);
      assert.throws(() => {
        db.prepare(
          `INSERT INTO launches (assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json, home, path_env, clone_id, deadline_at, started_at)
           VALUES (1, 1, 1, 1, ?, 'noraneko-worker', 'unknown_cli', '[]', 'work/worker-dir', '/usr/bin', 1, ?, ?);`,
        ).run('b'.repeat(64), now, now);
      });
      const validLaunch = {
        id: 1,
        assignee_id: 1,
        ticket_id: 1,
        slot_id: 1,
        generation: 1,
        token_hash: 'b'.repeat(64),
        os_user: 'noraneko-worker',
        cli: 'claude',
        args_json: '[]',
        home: 'work/worker-dir',
        path_env: '/usr/bin',
        clone_id: 1,
        start_commit: null,
        pgid: null,
        pg_started_at: null,
        deadline_at: now,
        started_at: now,
        ended_at: null,
        end_reason: null,
        exit_code: null,
        revoked_at: null,
        revoke_reason: null,
        purpose: 'work',
      };
      LaunchRow.parse(validLaunch);
      assert.throws(() => LaunchRow.parse({ ...validLaunch, cli: 'unknown_cli' }));

      const validQuestion = {
        id: 1,
        request_id: 1,
        question_no: 'Q-1',
        question: '質問',
        options_json: '[]',
        recommended_option: null,
        recommendation_reason: null,
        free_text_allowed: 0,
        answer_option: null,
        answer_text: null,
        answered_record_seq: null,
      };
      OpenQuestionRow.parse(validQuestion);
      assert.throws(() => OpenQuestionRow.parse({ ...validQuestion, free_text_allowed: 2 }));

      const validRun = {
        id: 1,
        ticket_id: 1,
        target_commit: commit,
        os_user: 'noraneko-worker',
        all_required_ok: null,
        started_at: now,
        ended_at: null,
        delivery_id: null,
        interrupted_at: null,
        end_confirmed_at: null,
        end_confirmed_by_uid: null,
      };
      CheckRunRow.parse(validRun);
      CheckRunRow.parse({ ...validRun, all_required_ok: 0 });
      CheckRunRow.parse({ ...validRun, all_required_ok: 1 });
      assert.throws(() => CheckRunRow.parse({ ...validRun, all_required_ok: 2 }));

      const validItem = {
        run_id: 1,
        idx: 0,
        name: 'check',
        required: 1,
        ok: 1,
        exit_code: 0,
        duration_ms: 100,
        log_path: 'logs/checks/1.log',
        output_truncated: 0,
      };
      CheckItemRow.parse(validItem);
      assert.throws(() => CheckItemRow.parse({ ...validItem, required: 2 }));
      assert.throws(() => CheckItemRow.parse({ ...validItem, ok: 2 }));
      assert.throws(() => CheckItemRow.parse({ ...validItem, output_truncated: 2 }));
    } finally {
      db.close();
    }
  });
});
