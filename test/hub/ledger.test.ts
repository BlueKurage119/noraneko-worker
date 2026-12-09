import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  applyTransition,
  beginIdempotency,
  computeDammDigit,
  computeIdempotencyDigest,
  finishIdempotency,
  formatWorkNo,
  openLedger,
  TRANSITION_TABLE,
  verifyWorkNo,
  withImmediateTransaction,
} from '../../src/hub/index.ts';

describe('台帳・状態機械・冪等性（A-04）', () => {
  it('A-04: 既存 DDL と外部キーが有効で、版0で表残り・版不一致の台帳は起動を止める', () => {
    const db = openLedger(':memory:');
    try {
      // 外部キー制約により存在しない project_id の tickets 挿入が拒否される
      assert.throws(() => {
        db.prepare(
          `INSERT INTO tickets (
            project_id, work_seq, work_no, requirement, acceptance_json,
            base_branch, work_branch, created_by, state, route,
            last_transition_seq, created_at, updated_at
          ) VALUES (999, 1, 'NRK-0000011', 'req', '["a"]', 'main', 'noraneko/NRK-0000011',
                    'orchestrator', 'opened', 'normal', 0, '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')`,
        ).run();
      });
    } finally {
      db.close();
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'noraneko-ledger-'));
    try {
      const badVerPath = path.join(tmpDir, 'bad-ver.db');
      const rawDb1 = new DatabaseSync(badVerPath);
      rawDb1.exec('CREATE TABLE dummy (id INTEGER PRIMARY KEY); PRAGMA user_version = 0;');
      rawDb1.close();
      assert.throws(() => openLedger(badVerPath), /user_version が 0/);

      const wrongVerPath = path.join(tmpDir, 'wrong-ver.db');
      const rawDb2 = new DatabaseSync(wrongVerPath);
      rawDb2.exec('PRAGMA user_version = 99;');
      rawDb2.close();
      assert.throws(() => openLedger(wrongVerPath), /台帳の版が一致しません/);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('A-04: Damm 検査数字の計算と検証が仕様どおりに動作する', () => {
    assert.equal(computeDammDigit('000123'), 4);
    assert.equal(formatWorkNo(123), 'NRK-0001234');
    assert.equal(verifyWorkNo('NRK-0001234'), true);
    assert.equal(verifyWorkNo('NRK-0001235'), false);
    assert.equal(verifyWorkNo('NRK-0000014'), false);
    const w1 = formatWorkNo(1);
    assert.equal(w1, 'NRK-0000013');
    assert.equal(verifyWorkNo(w1), true);
  });

  it('A-04: 遷移表の全31行と初回範囲（No.17を含む12行）が正しい', () => {
    assert.equal(TRANSITION_TABLE.length, 31);
    const firstScopeNos = TRANSITION_TABLE.filter((r) => r.inFirstScope).map((r) => r.no);
    assert.deepEqual(firstScopeNos, [1, 2, 4, 5, 6, 8, 11, 12, 13, 14, 17, 29]);

    const no17 = TRANSITION_TABLE[16];
    assert.ok(no17 !== undefined);
    assert.equal(no17.no, 17);
    assert.deepEqual(no17.from, ['accepting']);
    assert.deepEqual(no17.to, { kind: 'states', states: ['escalated'] });
    assert.equal(no17.countsReturn, 'increment');
  });

  it('A-04: 遷移・通知・業務記録が失敗時にすべて巻き戻される', () => {
    const db = openLedger(':memory:');
    try {
      const now = '2026-12-09T00:00:00.000Z';
      db.prepare(
        `INSERT INTO projects (name, repo_path, default_base_branch, operation_mode, supervisor_git_name, supervisor_git_email, created_at)
         VALUES ('demo', '/tmp/r', 'main', 'trial', 'Sup', 's@example.invalid', ?)`,
      ).run(now);
      const w1 = formatWorkNo(1);
      db.prepare(
        `INSERT INTO tickets (
          project_id, work_seq, work_no, requirement, acceptance_json,
          base_branch, work_branch, created_by, state, route,
          last_transition_seq, created_at, updated_at
        ) VALUES (1, 1, ?, 'req', '["a"]', 'main', ?, 'orchestrator', 'opened', 'normal', 0, ?, ?)`,
      ).run(w1, `noraneko/${w1}`, now, now);

      applyTransition(db, {
        ticketId: 1,
        transitionNo: 1,
        operation: 'post_contract',
        actor: 'orchestrator',
        toState: 'opened',
        actorKind: 'orchestrator',
        actorRef: 'orchestrator',
        evidenceKind: null,
        evidenceRef: null,
        at: now,
      });

      assert.throws(() => {
        withImmediateTransaction(db, () => {
          applyTransition(db, {
            ticketId: 1,
            transitionNo: 2,
            operation: 'claim_contract',
            actor: 'slot_assignee',
            toState: 'designing',
            actorKind: 'assignee',
            actorRef: '1',
            evidenceKind: null,
            evidenceRef: null,
            at: now,
          });
          throw new Error('強制ロールバック');
        });
      }, /強制ロールバック/);

      const ticket = db.prepare('SELECT state, last_transition_seq FROM tickets WHERE id = 1').get() as {
        state: string;
        last_transition_seq: number;
      };
      assert.equal(ticket.state, 'opened');
      assert.equal(ticket.last_transition_seq, 1);

      const postsCount = (db.prepare('SELECT COUNT(*) AS cnt FROM posts').get() as { cnt: number }).cnt;
      assert.equal(postsCount, 1);
    } finally {
      db.close();
    }
  });

  it('A-04: 同一キーの並行実行(in_progress)・衝突・確定応答・retryable を区別する', () => {
    const db = openLedger(':memory:');
    try {
      const now = '2026-12-09T00:00:00.000Z';
      const d1 = computeIdempotencyDigest('post_contract', { project: 'demo' });
      const d2 = computeIdempotencyDigest('post_contract', { project: 'other' });

      // 1. 取得 -> in_progress
      const first = beginIdempotency(db, {
        callerKind: 'orchestrator',
        callerRef: 'orchestrator',
        idemKey: 'key_12345678',
        operation: 'post_contract',
        contentDigest: d1,
        now,
      });
      assert.equal(first.kind, 'acquired');

      // 2. 並行の同内容 -> in_progress
      const parallel = beginIdempotency(db, {
        callerKind: 'orchestrator',
        callerRef: 'orchestrator',
        idemKey: 'key_12345678',
        operation: 'post_contract',
        contentDigest: d1,
        now,
      });
      assert.equal(parallel.kind, 'in_progress');

      // 3. 別内容 -> conflict
      const conflict = beginIdempotency(db, {
        callerKind: 'orchestrator',
        callerRef: 'orchestrator',
        idemKey: 'key_12345678',
        operation: 'post_contract',
        contentDigest: d2,
        now,
      });
      assert.equal(conflict.kind, 'conflict');

      // 4. retryable 保存 -> 再試行で acquired に戻る
      finishIdempotency(db, {
        callerKind: 'orchestrator',
        callerRef: 'orchestrator',
        idemKey: 'key_12345678',
        status: 'retryable',
        responseJson: JSON.stringify({ outcome: 'rejected' }),
        now,
      });
      const retried = beginIdempotency(db, {
        callerKind: 'orchestrator',
        callerRef: 'orchestrator',
        idemKey: 'key_12345678',
        operation: 'post_contract',
        contentDigest: d1,
        now,
      });
      assert.equal(retried.kind, 'acquired');

      // 5. accepted 確定 -> cached が返る
      finishIdempotency(db, {
        callerKind: 'orchestrator',
        callerRef: 'orchestrator',
        idemKey: 'key_12345678',
        status: 'accepted',
        responseJson: JSON.stringify({ outcome: 'accepted', hub: { ok: 1 }, external: [] }),
        now,
      });
      const cached = beginIdempotency(db, {
        callerKind: 'orchestrator',
        callerRef: 'orchestrator',
        idemKey: 'key_12345678',
        operation: 'post_contract',
        contentDigest: d1,
        now,
      });
      assert.equal(cached.kind, 'cached');
    } finally {
      db.close();
    }
  });
});
