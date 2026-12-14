import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { CloneRow, LEDGER_DDL, USER_VERSION } from '../../src/contracts/ledger-schema.ts';
import { openExistingLedger, openLedger } from '../../src/hub/index.ts';
import { migrateLedgerToCurrent } from '../../src/hub/ledger.ts';
import { ledgerDdlV1, ledgerDdlV2, ledgerDdlV3 } from './legacy-ledger.ts';

// Issue 51 C-06：台帳の版4（clones の作り直し）

const NOW = '2026-12-09T00:00:00.000Z';
const MIGRATED_AT = '2026-12-14T03:00:00.000Z';
const COMMIT = 'a'.repeat(40);

type SeedKind = 'v1' | 'v2' | 'v3';

// 旧版の台帳（データ入り）を作る。
// ticket1：進行中（clone 11 → active）、ticket2：done（clone 12 → legacy_terminal）、ticket3：cancelled（clone 13 → legacy_terminal）、
// ticket4：done で clone 14 は破棄済み（→ discarded）。起動記録は clone 11・12 を指す
function seedLedger(dbPath: string, kind: SeedKind, extra: 'none' | 'bad_fk' | 'bad_chain' = 'none'): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = OFF;');
  const ddl = kind === 'v1' ? ledgerDdlV1() : kind === 'v2' ? ledgerDdlV2() : ledgerDdlV3();
  for (const d of ddl) {
    db.exec(d);
  }
  db.exec(`INSERT INTO projects (id, name, repo_path, default_base_branch, operation_mode, supervisor_git_name, supervisor_git_email, created_at)
    VALUES (1, 'demo', '/repo', 'main', 'trial', 'S', 's@example.invalid', '${NOW}');`);
  const states: Array<[number, string]> = [
    [1, 'building'],
    [2, 'done'],
    [3, 'cancelled'],
    [4, 'done'],
  ];
  for (const [id, state] of states) {
    db.exec(`INSERT INTO tickets (id, project_id, work_seq, work_no, requirement, acceptance_json, base_branch, work_branch, created_by, state, route, return_count, last_transition_seq, created_at, updated_at)
      VALUES (${id}, 1, ${id}, 'NRK-000000${id}', 'r', '[]', 'main', 'noraneko/NRK-000000${id}', 'orchestrator', '${state}', 'normal', 0, 0, '${NOW}', '${NOW}');
      INSERT INTO rosters (id, ticket_id, version, proposed_by, independence_ok, independence_detail_json, created_at)
      VALUES (${id}, ${id}, 1, 'orchestrator', 1, '{}', '${NOW}');
      INSERT INTO roster_slots (id, roster_id, phase, is_lead, vendor, cli, model, model_vendor, in_table)
      VALUES (${id}, ${id}, 'design', 1, 'anthropic', 'claude', 'm', 'anthropic', 1);
      INSERT INTO assignees (id, slot_id, vendor, model, tags_json, available, git_author_name, git_author_email, assigned_at)
      VALUES (${id}, ${id}, 'anthropic', 'm', '[]', 1, 'n', 'e@example.invalid', '${NOW}');`);
  }
  db.exec(`INSERT INTO clones (id, slot_id, path, owner_user, base_commit, created_at, discarded_at) VALUES
    (11, 1, '/c/NRK-0000001/1', 'w', '${COMMIT}', '2026-12-01T00:00:00.000Z', NULL),
    (12, 2, '/c/NRK-0000002/2', 'w', '${COMMIT}', '2026-12-02T00:00:00.000Z', NULL),
    (13, 3, '/c/NRK-0000003/3', 'w', '${COMMIT}', '2026-12-03T00:00:00.000Z', NULL),
    (14, 4, '/c/NRK-0000004/4', 'w', '${COMMIT}', '2026-12-04T00:00:00.000Z', '2026-12-05T00:00:00.000Z');`);
  // 起動記録（clone 11 は進行中のチケット、clone 12 は done のチケット）。旧起動の証拠①（boot_close_launch の記録）つき
  db.exec(`INSERT INTO launches (id, assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json, home, path_env, clone_id, deadline_at, started_at, ended_at, end_reason, revoked_at, revoke_reason)
    VALUES
    (21, 1, 1, 1, 1, '${'a'.repeat(64)}', 'w', 'claude', '[]', '/h', '/usr/bin', 11, '${NOW}', '${NOW}', '${NOW}', 'timeout', '${NOW}', 'killed'),
    (22, 2, 2, 2, 1, '${'b'.repeat(64)}', 'w', 'claude', '[]', '/h', '/usr/bin', 12, '${NOW}', '${NOW}', '${NOW}', 'exited', '${NOW}', 'exited');
    INSERT INTO operation_log (at, caller_kind, caller_ref, operation, target, result, reject_category, detail)
    VALUES ('${NOW}', 'hub', 'hub', 'boot_close_launch', 'launch:21', 'accepted', NULL, '{}');`);
  if (extra === 'bad_fk') {
    // 存在しないクローンを指す起動記録（外部キーの破れ）
    db.exec(`INSERT INTO launches (id, assignee_id, ticket_id, slot_id, generation, token_hash, os_user, cli, args_json, home, path_env, clone_id, deadline_at, started_at)
      VALUES (23, 3, 3, 3, 1, '${'c'.repeat(64)}', 'w', 'claude', '[]', '/h', '/usr/bin', 999, '${NOW}', '${NOW}');`);
  }
  if (extra === 'bad_chain') {
    db.exec(`INSERT INTO approval_records (seq, ticket_id, project_id, kind, input_json, shown_target_json, config_version, device, at, prev_hash, hash)
      VALUES (1, 1, 1, 'design_approval', '{}', '{}', NULL, 'd', '${NOW}', '${'f'.repeat(64)}', '${'e'.repeat(64)}');`);
  }
  const version = kind === 'v1' ? 1 : kind === 'v2' ? 2 : 3;
  db.exec(`PRAGMA user_version = ${version};`);
  return db;
}

describe('Issue 51 C-06：台帳の版4', () => {
  let tmp: string;
  let seq = 0;
  before(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'noraneko-ledger-v4-'));
  });
  after(() => {
    rmSync(tmp, { recursive: true, force: true });
  });
  const newPath = () => {
    seq += 1;
    return path.join(tmp, `l${seq}.db`);
  };
  const userVersion = (db: DatabaseSync) =>
    (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  const foreignKeys = (db: DatabaseSync) =>
    (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys;

  it('C-06: 空の版0は最新の DDL で初期化され、版4になる', () => {
    const db = openLedger(newPath());
    try {
      assert.equal(USER_VERSION, 4);
      assert.equal(userVersion(db), 4);
      const cols = (db.prepare('PRAGMA table_info(clones)').all() as { name: string }[]).map((c) => c.name);
      for (const c of ['generation', 'status', 'requested_at', 'hold_seq', 'released_hold_seq', 'rebuild_count']) {
        assert.ok(cols.includes(c), c);
      }
      assert.equal(foreignKeys(db), 1);
    } finally {
      db.close();
    }
  });

  for (const kind of ['v1', 'v2', 'v3'] as const) {
    const from = Number(kind.slice(1));
    it(`C-06: 版${from}から版4への移行：行の写し方、id と launches.clone_id の保存、外部キー検査、操作記録`, () => {
      const p = newPath();
      seedLedger(p, kind).close();
      const db = openLedger(p, () => MIGRATED_AT);
      try {
        assert.equal(userVersion(db), 4);
        assert.equal(foreignKeys(db), 1);
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
        const rows = (db.prepare('SELECT * FROM clones ORDER BY id').all() as unknown[]).map((r) => CloneRow.parse(r));
        assert.deepEqual(
          rows.map((r) => [r.id, r.status, r.hold_reason, r.hold_seq]),
          [
            [11, 'active', null, 0],
            [12, 'discard_hold', 'legacy_terminal', 1],
            [13, 'discard_hold', 'legacy_terminal', 1],
            [14, 'discarded', null, 0],
          ],
        );
        for (const r of rows) {
          assert.equal(r.generation, null);
          assert.equal(r.requested_at, r.created_at);
          assert.equal(r.rebuild_count, 0);
          assert.equal(r.released_at, null);
          assert.equal(r.released_by_uid, null);
          assert.equal(r.released_hold_seq, null);
          assert.equal(r.owner_user, 'w');
          assert.equal(r.base_commit, COMMIT);
        }
        for (const r of rows.filter((x) => x.status === 'discard_hold')) {
          // 移行のトランザクションを始めた時刻（全行で同じ）。差分・未追跡は確かめていない（NULL）
          assert.equal(r.hold_at, MIGRATED_AT);
          assert.equal(r.hold_dirty_tracked, null);
          assert.equal(r.hold_untracked, null);
          assert.equal(r.discarded_at, null);
        }
        assert.equal(rows[3]?.discarded_at, '2026-12-05T00:00:00.000Z');
        assert.equal(rows[0]?.hold_at, null);
        // 起動記録が指すクローンの id が保たれる
        assert.deepEqual(
          (db.prepare('SELECT id, clone_id FROM launches ORDER BY id').all() as { id: number; clone_id: number }[]).map(
            (r) => [r.id, r.clone_id],
          ),
          [
            [21, 11],
            [22, 12],
          ],
        );
        // 操作記録
        const v4Log = db
          .prepare("SELECT at, detail FROM operation_log WHERE operation = 'ledger_v4_migration'")
          .all() as {
          at: string;
          detail: string;
        }[];
        assert.equal(v4Log.length, 1);
        assert.equal(v4Log[0]?.at, MIGRATED_AT);
        assert.deepEqual(JSON.parse(v4Log[0]?.detail ?? '{}'), {
          from_version: from,
          active: 1,
          legacy_terminal: 2,
          discarded: 1,
        });
        // 版1・2からは、旧起動の登録・承認連鎖の検証・ledger_v3_migration が今までどおり行われる
        const v3Log = db.prepare("SELECT detail FROM operation_log WHERE operation = 'ledger_v3_migration'").all() as {
          detail: string;
        }[];
        const legacy = db.prepare('SELECT launch_id, reason FROM launch_end_unconfirmed').all() as {
          launch_id: number;
          reason: string;
        }[];
        if (from < 3) {
          assert.equal(v3Log.length, 1);
          assert.deepEqual(JSON.parse(v3Log[0]?.detail ?? '{}'), { from_version: from, legacy_boot_close_count: 1 });
          assert.deepEqual(
            legacy.map((l) => ({ ...l })),
            [{ launch_id: 21, reason: 'legacy_boot_close' }],
          );
        } else {
          assert.equal(v3Log.length, 0);
        }
        // 枠ごとの active は1つ：同じ枠に2つ目の active は入らず、active でない行は何行でも入る
        const ins = (st: string, p2: string) =>
          db
            .prepare(
              `INSERT INTO clones (slot_id, path, owner_user, base_commit, status, requested_at, created_at)
               VALUES (1, ?, 'w', ?, ?, ?, ?)`,
            )
            .run(p2, COMMIT, st, NOW, NOW);
        assert.throws(() => ins('active', '/c/dup-active'), /UNIQUE/);
        assert.doesNotThrow(() => ins('superseded', '/c/g2'));
        assert.doesNotThrow(() => ins('superseded', '/c/g3'));
        // 状態ごとの必須の列
        assert.throws(() =>
          db
            .prepare(
              `INSERT INTO clones (slot_id, path, owner_user, base_commit, status, requested_at) VALUES (1, '/c/h', 'w', ?, 'discard_hold', ?)`,
            )
            .run(COMMIT, NOW),
        );
        assert.throws(() =>
          db
            .prepare(
              `INSERT INTO clones (slot_id, path, owner_user, base_commit, status, requested_at, created_at) VALUES (1, '/c/d', 'w', ?, 'discarded', ?, ?)`,
            )
            .run(COMMIT, NOW, NOW),
        );
        assert.throws(() => db.prepare(`UPDATE clones SET released_at = ? WHERE id = 11`).run(NOW));
      } finally {
        db.close();
      }
      // 移行済みの台帳は、もう一度開いても変わらない
      const again = openLedger(p, () => '2026-12-20T00:00:00.000Z');
      try {
        assert.equal(
          (
            again.prepare("SELECT COUNT(*) AS n FROM operation_log WHERE operation = 'ledger_v4_migration'").get() as {
              n: number;
            }
          ).n,
          1,
        );
      } finally {
        again.close();
      }
    });
  }

  for (const kind of ['v1', 'v2', 'v3'] as const) {
    const from = Number(kind.slice(1));
    const stillOldShape = (db: DatabaseSync) => {
      assert.equal(userVersion(db), from);
      const cols = (db.prepare('PRAGMA table_info(clones)').all() as { name: string }[]).map((c) => c.name);
      assert.ok(!cols.includes('status'));
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM clones').get() as { n: number }).n, 4);
      assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'clones_v4'").get(), undefined);
      assert.equal(
        (
          db.prepare("SELECT COUNT(*) AS n FROM operation_log WHERE operation LIKE 'ledger_v%_migration'").get() as {
            n: number;
          }
        ).n,
        0,
      );
      assert.equal(
        db.prepare("SELECT name FROM sqlite_master WHERE name = 'launch_reservations'").get() === undefined,
        from < 3,
      );
    };

    it(`C-06: 版${from}の移行が途中（行の写しの後・確定の前の検査の後）で失敗すると、開始時の版と中身のまま開け、foreign_keys が ON に戻る`, () => {
      for (const step of ['v3_to_v4_copied', 'checks_passed'] as const) {
        const p = newPath();
        const seeded = seedLedger(p, kind);
        seeded.exec('PRAGMA foreign_keys = ON;');
        assert.throws(
          () =>
            migrateLedgerToCurrent(seeded, from as 1 | 2 | 3, () => MIGRATED_AT, {
              afterStep: (s) => {
                if (s === step) throw new Error(`試験の失敗（${step}）`);
              },
            }),
          /試験の失敗/,
        );
        assert.equal(foreignKeys(seeded), 1);
        stillOldShape(seeded);
        seeded.close();
        // openLedger 経由でも同じ（失敗して閉じる）
        assert.throws(
          () =>
            openLedger(p, () => MIGRATED_AT, {
              afterStep: (s) => {
                if (s === step) throw new Error(`試験の失敗（${step}）`);
              },
            }),
          /試験の失敗/,
        );
        const reopened = new DatabaseSync(p);
        try {
          stillOldShape(reopened);
        } finally {
          reopened.close();
        }
      }
    });

    it(`C-06: 版${from}の移行が外部キー検査・承認連鎖の検証で失敗すると、開始時の版と中身のまま開け、foreign_keys が ON に戻る`, () => {
      for (const extra of ['bad_fk', 'bad_chain'] as const) {
        const p = newPath();
        const seeded = seedLedger(p, kind, extra);
        seeded.exec('PRAGMA foreign_keys = ON;');
        assert.throws(
          () => migrateLedgerToCurrent(seeded, from as 1 | 2 | 3, () => MIGRATED_AT, undefined),
          (err: unknown) => (extra === 'bad_fk' ? /外部キー検査/.test(String(err)) : true),
        );
        assert.equal(foreignKeys(seeded), 1);
        assert.equal(userVersion(seeded), from);
        assert.equal((seeded.prepare('SELECT COUNT(*) AS n FROM clones').get() as { n: number }).n, 4);
        assert.equal(seeded.prepare("SELECT name FROM sqlite_master WHERE name = 'clones_v4'").get(), undefined);
        seeded.close();
        assert.throws(() => openLedger(p, () => MIGRATED_AT));
        const reopened = new DatabaseSync(p);
        try {
          const cols = (reopened.prepare('PRAGMA table_info(clones)').all() as { name: string }[]).map((c) => c.name);
          assert.ok(!cols.includes('status'));
          assert.equal(userVersion(reopened), from);
        } finally {
          reopened.close();
        }
      }
    });
  }

  it('C-06（指摘01）: 存在しない枠を指し、どの起動からも参照されない孤立クローン行は、黙って落ちず、移行が失敗して巻き戻る', () => {
    const p = newPath();
    const seeded = seedLedger(p, 'v3');
    seeded.exec(
      `INSERT INTO clones (id, slot_id, path, owner_user, base_commit, created_at, discarded_at)
       VALUES (15, 999, '/c/orphan', 'w', '${COMMIT}', '2026-12-06T00:00:00.000Z', NULL);`,
    );
    seeded.exec('PRAGMA foreign_keys = ON;');
    assert.throws(() => migrateLedgerToCurrent(seeded, 3, () => MIGRATED_AT, undefined), /外部キー検査|行が落ちました/);
    assert.equal(foreignKeys(seeded), 1);
    assert.equal(userVersion(seeded), 3);
    assert.equal((seeded.prepare('SELECT COUNT(*) AS n FROM clones').get() as { n: number }).n, 5);
    assert.equal(seeded.prepare('SELECT id FROM clones WHERE id = 15').get() !== undefined, true);
    assert.equal(seeded.prepare("SELECT name FROM sqlite_master WHERE name = 'clones_v4'").get(), undefined);
    seeded.close();
  });

  it('C-06: 知らない版は拒否し、confirm-ended と discard-clone が使う openExistingLedger は版4を開き版3を拒否する', () => {
    const v5 = newPath();
    const d5 = new DatabaseSync(v5);
    for (const d of LEDGER_DDL) d5.exec(d);
    d5.exec('PRAGMA user_version = 5;');
    d5.close();
    assert.throws(() => openLedger(v5), /台帳の版が一致しません/);
    assert.throws(() => openExistingLedger(v5), /台帳の版が版4ではありません/);

    const v4 = newPath();
    openLedger(v4).close();
    const opened = openExistingLedger(v4);
    assert.equal(userVersion(opened), 4);
    opened.close();

    const v3 = newPath();
    seedLedger(v3, 'v3').close();
    assert.throws(() => openExistingLedger(v3), /台帳の版が版4ではありません/);
    // 移行はしない（版3のまま）
    const check = new DatabaseSync(v3);
    assert.equal(userVersion(check), 3);
    check.close();
  });
});
